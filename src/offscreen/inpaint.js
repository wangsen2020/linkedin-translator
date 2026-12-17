function colorDist(r1, g1, b1, r2, g2, b2) {
  return Math.hypot(r1 - r2, g1 - g2, b1 - b2);
}

function sampleRowBorderColumn(patchData, patchW, x, rowStart, rowEnd, bgModeRgb, outlierThreshold) {
  if (rowStart > rowEnd) return null;
  const [mr, mg, mb] = bgModeRgb;
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let count = 0;

  for (let y = rowStart; y <= rowEnd; y += 1) {
    const idx = (y * patchW + x) * 4;
    const r = patchData[idx];
    const g = patchData[idx + 1];
    const b = patchData[idx + 2];
    if (colorDist(r, g, b, mr, mg, mb) <= outlierThreshold) {
      sr += r;
      sg += g;
      sb += b;
      count += 1;
    }
  }

  return count > 0 ? [sr / count, sg / count, sb / count] : null;
}

function fillMissingColumns(cols, fallbackRgb) {
  const n = cols.length;
  const validIndices = [];
  for (let i = 0; i < n; i += 1) {
    if (cols[i]) validIndices.push(i);
  }
  if (validIndices.length === 0) {
    return cols.map(() => [...fallbackRgb]);
  }

  const filled = cols.map((c) => (c ? [...c] : null));
  for (let i = 0; i < n; i += 1) {
    if (filled[i]) continue;
    let leftIdx = -1;
    let rightIdx = -1;
    for (let j = i - 1; j >= 0; j -= 1) {
      if (cols[j]) {
        leftIdx = j;
        break;
      }
    }
    for (let j = i + 1; j < n; j += 1) {
      if (cols[j]) {
        rightIdx = j;
        break;
      }
    }

    if (leftIdx !== -1 && rightIdx !== -1) {
      const t = (i - leftIdx) / (rightIdx - leftIdx);
      filled[i] = [
        cols[leftIdx][0] * (1 - t) + cols[rightIdx][0] * t,
        cols[leftIdx][1] * (1 - t) + cols[rightIdx][1] * t,
        cols[leftIdx][2] * (1 - t) + cols[rightIdx][2] * t
      ];
    } else if (leftIdx !== -1) {
      filled[i] = [...cols[leftIdx]];
    } else {
      filled[i] = [...cols[rightIdx]];
    }
  }
  return filled;
}

function smoothColumns3(cols) {
  const n = cols.length;
  if (n <= 2) return cols;
  return cols.map((_, i) => {
    let sr = 0;
    let sg = 0;
    let sb = 0;
    let count = 0;
    for (let d = -1; d <= 1; d += 1) {
      const idx = i + d;
      if (idx < 0 || idx >= n) continue;
      sr += cols[idx][0];
      sg += cols[idx][1];
      sb += cols[idx][2];
      count += 1;
    }
    return [sr / count, sg / count, sb / count];
  });
}

function dilateMask(mask, w, h, radius) {
  if (radius <= 0) return new Uint8Array(mask);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (!mask[y * w + x]) continue;
      const yMin = Math.max(0, y - radius);
      const yMax = Math.min(h - 1, y + radius);
      const xMin = Math.max(0, x - radius);
      const xMax = Math.min(w - 1, x + radius);
      for (let ny = yMin; ny <= yMax; ny += 1) {
        const rowOff = ny * w;
        for (let nx = xMin; nx <= xMax; nx += 1) {
          out[rowOff + nx] = 1;
        }
      }
    }
  }
  return out;
}

function applyDilatedStrokeFill(
  patchData,
  patchW,
  offsetX,
  offsetY,
  maskW,
  maskH,
  mask,
  bgEstR,
  bgEstG,
  bgEstB,
  dilateRadius
) {
  const dilate1 = dilateMask(mask, maskW, maskH, 1);
  const dilate2 = dilateMask(mask, maskW, maskH, dilateRadius);

  for (let ly = 0; ly < maskH; ly += 1) {
    const gy = offsetY + ly;
    for (let lx = 0; lx < maskW; lx += 1) {
      const mIdx = ly * maskW + lx;
      if (!dilate2[mIdx]) continue;
      const pIdx = (gy * patchW + (offsetX + lx)) * 4;
      const bgr = bgEstR[mIdx];
      const bgg = bgEstG[mIdx];
      const bgb = bgEstB[mIdx];

      if (dilate1[mIdx]) {
        patchData[pIdx] = Math.round(bgr);
        patchData[pIdx + 1] = Math.round(bgg);
        patchData[pIdx + 2] = Math.round(bgb);
      } else {
        patchData[pIdx] = Math.round(bgr * 0.65 + patchData[pIdx] * 0.35);
        patchData[pIdx + 1] = Math.round(bgg * 0.65 + patchData[pIdx + 1] * 0.35);
        patchData[pIdx + 2] = Math.round(bgb * 0.65 + patchData[pIdx + 2] * 0.35);
      }
    }
  }
}

function onionPeelHarmonicInpaint(patchData, patchW, patchH, fullMask, innerDilateMask, invalidSeedMask) {
  const total = patchW * patchH;
  const curR = new Float32Array(total);
  const curG = new Float32Array(total);
  const curB = new Float32Array(total);
  const remaining = new Uint8Array(fullMask);

  for (let p = 0; p < total; p += 1) {
    const pIdx = p * 4;
    curR[p] = patchData[pIdx];
    curG[p] = patchData[pIdx + 1];
    curB[p] = patchData[pIdx + 2];
  }

  const runWavefront = (ignoreInvalid) => {
    const updatesP = [];
    const updatesR = [];
    const updatesG = [];
    const updatesB = [];
    let hasRemaining = false;

    for (let y = 0; y < patchH; y += 1) {
      for (let x = 0; x < patchW; x += 1) {
        const p = y * patchW + x;
        if (!remaining[p]) continue;
        hasRemaining = true;

        let sr = 0;
        let sg = 0;
        let sb = 0;
        let sw = 0;

        const y0 = Math.max(0, y - 2);
        const y1 = Math.min(patchH - 1, y + 2);
        const x0 = Math.max(0, x - 2);
        const x1 = Math.min(patchW - 1, x + 2);
        for (let ny = y0; ny <= y1; ny += 1) {
          const dy = ny - y;
          for (let nx = x0; nx <= x1; nx += 1) {
            const dx = nx - x;
            if (dx === 0 && dy === 0) continue;
            const nIdx = ny * patchW + nx;
            if (remaining[nIdx]) continue;
            if (!ignoreInvalid && invalidSeedMask && invalidSeedMask[nIdx]) continue;
            const w = 1 / (dx * dx + dy * dy);
            sr += curR[nIdx] * w;
            sg += curG[nIdx] * w;
            sb += curB[nIdx] * w;
            sw += w;
          }
        }

        if (sw > 0) {
          updatesP.push(p);
          updatesR.push(sr / sw);
          updatesG.push(sg / sw);
          updatesB.push(sb / sw);
        }
      }
    }

    for (let i = 0; i < updatesP.length; i += 1) {
      const p = updatesP[i];
      curR[p] = updatesR[i];
      curG[p] = updatesG[i];
      curB[p] = updatesB[i];
      remaining[p] = 0;
    }

    return { hasRemaining, filledCount: updatesP.length };
  };

  for (let iter = 0; iter < 24; iter += 1) {
    const step1 = runWavefront(false);
    if (!step1.hasRemaining) break;
    if (step1.filledCount === 0) {
      const step2 = runWavefront(true);
      if (step2.filledCount === 0) break;
    }
  }

  // Jacobi harmonic smoothing passes strictly inside fullMask (keeping surrounding photo pixels pinned)
  const tmpR = new Float32Array(curR);
  const tmpG = new Float32Array(curG);
  const tmpB = new Float32Array(curB);
  const neighbors = [
    [0, -1],
    [0, 1],
    [-1, 0],
    [1, 0]
  ];

  for (let pass = 0; pass < 4; pass += 1) {
    for (let y = 0; y < patchH; y += 1) {
      for (let x = 0; x < patchW; x += 1) {
        const p = y * patchW + x;
        if (!fullMask[p]) continue;
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let cnt = 0;
        for (let k = 0; k < 4; k += 1) {
          const nx = x + neighbors[k][0];
          const ny = y + neighbors[k][1];
          if (nx < 0 || nx >= patchW || ny < 0 || ny >= patchH) continue;
          const nIdx = ny * patchW + nx;
          sr += curR[nIdx];
          sg += curG[nIdx];
          sb += curB[nIdx];
          cnt += 1;
        }
        if (cnt > 0) {
          tmpR[p] = sr / cnt;
          tmpG[p] = sg / cnt;
          tmpB[p] = sb / cnt;
        }
      }
    }
    curR.set(tmpR);
    curG.set(tmpG);
    curB.set(tmpB);
  }

  for (let p = 0; p < total; p += 1) {
    if (!fullMask[p]) continue;
    const pIdx = p * 4;
    if (innerDilateMask[p]) {
      patchData[pIdx] = Math.round(curR[p]);
      patchData[pIdx + 1] = Math.round(curG[p]);
      patchData[pIdx + 2] = Math.round(curB[p]);
    } else {
      patchData[pIdx] = Math.round(curR[p] * 0.78 + patchData[pIdx] * 0.22);
      patchData[pIdx + 1] = Math.round(curG[p] * 0.78 + patchData[pIdx + 1] * 0.22);
      patchData[pIdx + 2] = Math.round(curB[p] * 0.78 + patchData[pIdx + 2] * 0.22);
    }
  }
}

function hasDirectionalPattern(patchData, patchW, patchH, fullMask, invalidSeedMask) {
  let validCount = 0;
  let strongCount = 0;

  for (let y = 1; y < patchH - 1; y += 1) {
    for (let x = 1; x < patchW - 1; x += 1) {
      let cleanNeighborhood = true;
      const lums = new Float32Array(9);
      let k = 0;
      for (let dy = -1; dy <= 1 && cleanNeighborhood; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const np = (y + dy) * patchW + (x + dx);
          if (fullMask[np] || (invalidSeedMask && invalidSeedMask[np])) {
            cleanNeighborhood = false;
            break;
          }
          const pIdx = np * 4;
          lums[k] = 0.299 * patchData[pIdx] + 0.587 * patchData[pIdx + 1] + 0.114 * patchData[pIdx + 2];
          k += 1;
        }
      }
      if (!cleanNeighborhood) continue;

      validCount += 1;
      const gx = lums[2] + 2 * lums[5] + lums[8] - (lums[0] + 2 * lums[3] + lums[6]);
      const gy = lums[6] + 2 * lums[7] + lums[8] - (lums[0] + 2 * lums[1] + lums[2]);
      const mag = Math.hypot(gx, gy) / 4;
      if (mag >= 32) {
        strongCount += 1;
      }
    }
  }

  return validCount >= 24 && strongCount / validCount >= 0.025;
}

function localPatchMatchInpaint(
  patchData,
  origData,
  patchW,
  patchH,
  fullMask,
  innerDilateMask,
  invalidSeedMask,
  patchRadius
) {
  const total = patchW * patchH;
  const R = patchRadius;
  const validSource = new Uint8Array(total);
  const validX = [];
  const validY = [];

  for (let sy = R; sy < patchH - R; sy += 1) {
    for (let sx = R; sx < patchW - R; sx += 1) {
      let ok = true;
      for (let dy = -R; dy <= R && ok; dy += 1) {
        const rowOff = (sy + dy) * patchW;
        for (let dx = -R; dx <= R; dx += 1) {
          const sp = rowOff + (sx + dx);
          if (fullMask[sp] || (invalidSeedMask && invalidSeedMask[sp])) {
            ok = false;
            break;
          }
        }
      }
      if (ok) {
        validSource[sy * patchW + sx] = 1;
        validX.push(sx);
        validY.push(sy);
      }
    }
  }

  const validCount = validX.length;
  if (validCount < 8) return;

  const targetIndexMap = new Int32Array(total);
  targetIndexMap.fill(-1);
  const targetX = [];
  const targetY = [];
  const targetP = [];

  for (let y = 0; y < patchH; y += 1) {
    for (let x = 0; x < patchW; x += 1) {
      const p = y * patchW + x;
      if (fullMask[p]) {
        targetIndexMap[p] = targetP.length;
        targetX.push(x);
        targetY.push(y);
        targetP.push(p);
      }
    }
  }

  const targetCount = targetP.length;
  if (targetCount === 0) return;

  const curR = new Float32Array(total);
  const curG = new Float32Array(total);
  const curB = new Float32Array(total);
  const knownMask = new Uint8Array(total);
  for (let p = 0; p < total; p += 1) {
    const pIdx = p * 4;
    curR[p] = patchData[pIdx];
    curG[p] = patchData[pIdx + 1];
    curB[p] = patchData[pIdx + 2];
    knownMask[p] = fullMask[p] ? 0 : 1;
  }

  let seed = 1337;
  const randInt = (max) => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed % max;
  };

  const nnfX = new Int16Array(total);
  const nnfY = new Int16Array(total);
  const nnfD = new Float32Array(total);
  nnfD.fill(Infinity);

  const evalMaskedPatchDist = (tx, ty, sx, sy, bestDist) => {
    const ddx = sx - tx;
    const ddy = sy - ty;
    const spatialPenalty = 0.08 * (ddx * ddx + ddy * ddy);
    if (spatialPenalty >= bestDist) return Infinity;

    let errSum = 0;
    let weightSum = 0;

    for (let dy = -R; dy <= R; dy += 1) {
      const ny = ty + dy;
      if (ny < 0 || ny >= patchH) continue;
      const syRow = (sy + dy) * patchW;
      const tyRow = ny * patchW;
      for (let dx = -R; dx <= R; dx += 1) {
        const nx = tx + dx;
        if (nx < 0 || nx >= patchW) continue;
        const tp = tyRow + nx;
        if (!knownMask[tp] || (invalidSeedMask && invalidSeedMask[tp])) continue;

        const spIdx = (syRow + (sx + dx)) * 4;
        const w = fullMask[tp] ? 1.0 : 2.5;
        const dr = (fullMask[tp] ? curR[tp] : origData[tp * 4]) - origData[spIdx];
        const dg = (fullMask[tp] ? curG[tp] : origData[tp * 4 + 1]) - origData[spIdx + 1];
        const db = (fullMask[tp] ? curB[tp] : origData[tp * 4 + 2]) - origData[spIdx + 2];
        errSum += w * (dr * dr + dg * dg + db * db);
        weightSum += w;
      }
    }

    if (weightSum === 0) return Infinity;
    return errSum / weightSum + spatialPenalty;
  };

  const tryCell = (tp, tx, ty, cx, cy) => {
    if (cx < R || cx >= patchW - R || cy < R || cy >= patchH - R) return;
    if (!validSource[cy * patchW + cx]) return;
    const d = evalMaskedPatchDist(tx, ty, cx, cy, nnfD[tp]);
    if (d < nnfD[tp]) {
      nnfX[tp] = cx;
      nnfY[tp] = cy;
      nnfD[tp] = d;
    }
  };

  const maxSearchRad = Math.max(4, Math.max(patchW, patchH));
  const cardDist = R * 2 + 2;
  const cardOffsets = [
    [0, -cardDist],
    [0, cardDist],
    [-cardDist, 0],
    [cardDist, 0],
    [-cardDist, -cardDist],
    [cardDist, -cardDist],
    [-cardDist, cardDist],
    [cardDist, cardDist]
  ];

  // Phase 1: Layer-by-layer masked PatchMatch from known photo boundary inward
  // Ignore unknown interior pixels so thin lines keep exact phase alignment (zero blur bias).
  for (let layer = 0; layer < 20; layer += 1) {
    const layerCells = [];
    for (let ti = 0; ti < targetCount; ti += 1) {
      const p = targetP[ti];
      if (knownMask[p]) continue;
      const tx = targetX[ti];
      const ty = targetY[ti];
      let hasKnownNeighbor = false;
      for (let dy = -1; dy <= 1 && !hasKnownNeighbor; dy += 1) {
        const ny = ty + dy;
        if (ny < 0 || ny >= patchH) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = tx + dx;
          if (nx < 0 || nx >= patchW) continue;
          const np = ny * patchW + nx;
          if (knownMask[np] && !(invalidSeedMask && invalidSeedMask[np])) {
            hasKnownNeighbor = true;
            break;
          }
        }
      }
      if (hasKnownNeighbor) layerCells.push(ti);
    }

    if (layerCells.length === 0) break;

    for (let k = 0; k < layerCells.length; k += 1) {
      const ti = layerCells[k];
      const tp = targetP[ti];
      const tx = targetX[ti];
      const ty = targetY[ti];

      // Seed from already-matched neighboring pixels in previous or current layers
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = ty + dy;
        if (ny < 0 || ny >= patchH) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = tx + dx;
          if (nx < 0 || nx >= patchW) continue;
          const np = ny * patchW + nx;
          if (knownMask[np] && fullMask[np]) {
            tryCell(tp, tx, ty, nnfX[np] - dx, nnfY[np] - dy);
          }
        }
      }
      for (let c = 0; c < cardOffsets.length; c += 1) {
        tryCell(tp, tx, ty, tx + cardOffsets[c][0], ty + cardOffsets[c][1]);
      }
      for (let r = 0; r < 6; r += 1) {
        const ri = randInt(validCount);
        tryCell(tp, tx, ty, validX[ri], validY[ri]);
      }
      for (let rad = maxSearchRad; rad >= 2; rad = Math.floor(rad / 2)) {
        if (nnfD[tp] === Infinity) break;
        const rx = nnfX[tp] + randInt(rad * 2 + 1) - rad;
        const ry = nnfY[tp] + randInt(rad * 2 + 1) - rad;
        tryCell(tp, tx, ty, rx, ry);
      }
    }

    // Reverse scan propagation within the same layer so horizontal line structures lock across the peel
    for (let k = layerCells.length - 1; k >= 0; k -= 1) {
      const ti = layerCells[k];
      const tp = targetP[ti];
      const tx = targetX[ti];
      const ty = targetY[ti];
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = ty + dy;
        if (ny < 0 || ny >= patchH) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = tx + dx;
          if (nx < 0 || nx >= patchW) continue;
          const np = ny * patchW + nx;
          if (fullMask[np] && nnfD[np] < Infinity) {
            tryCell(tp, tx, ty, nnfX[np] - dx, nnfY[np] - dy);
          }
        }
      }
    }

    for (let k = 0; k < layerCells.length; k += 1) {
      const ti = layerCells[k];
      const tp = targetP[ti];
      if (nnfD[tp] < Infinity) {
        const spIdx = (nnfY[tp] * patchW + nnfX[tp]) * 4;
        curR[tp] = origData[spIdx];
        curG[tp] = origData[spIdx + 1];
        curB[tp] = origData[spIdx + 2];
      }
      knownMask[tp] = 1;
    }
  }

  // Ensure every target pixel is marked known before global EM refinement
  for (let ti = 0; ti < targetCount; ti += 1) {
    knownMask[targetP[ti]] = 1;
  }

  // Phase 2: 2 alternating EM PatchMatch refinement + weighted patch voting iterations
  const voteR = new Float32Array(total);
  const voteG = new Float32Array(total);
  const voteB = new Float32Array(total);
  const voteW = new Float32Array(total);

  for (let round = 0; round < 2; round += 1) {
    for (let ti = 0; ti < targetCount; ti += 1) {
      const tp = targetP[ti];
      nnfD[tp] =
        nnfD[tp] < Infinity
          ? evalMaskedPatchDist(targetX[ti], targetY[ti], nnfX[tp], nnfY[tp], Infinity)
          : Infinity;
      if (nnfD[tp] === Infinity) {
        const r0 = randInt(validCount);
        nnfX[tp] = validX[r0];
        nnfY[tp] = validY[r0];
        nnfD[tp] = evalMaskedPatchDist(targetX[ti], targetY[ti], nnfX[tp], nnfY[tp], Infinity);
      }
    }

    for (let iter = 0; iter < 2; iter += 1) {
      const forward = iter % 2 === 0;
      const start = forward ? 0 : targetCount - 1;
      const end = forward ? targetCount : -1;
      const step = forward ? 1 : -1;

      for (let ti = start; ti !== end; ti += step) {
        const tx = targetX[ti];
        const ty = targetY[ti];
        const tp = targetP[ti];

        if (forward) {
          if (tx > 0 && fullMask[tp - 1]) tryCell(tp, tx, ty, nnfX[tp - 1] + 1, nnfY[tp - 1]);
          if (ty > 0 && fullMask[tp - patchW]) tryCell(tp, tx, ty, nnfX[tp - patchW], nnfY[tp - patchW] + 1);
        } else {
          if (tx + 1 < patchW && fullMask[tp + 1]) tryCell(tp, tx, ty, nnfX[tp + 1] - 1, nnfY[tp + 1]);
          if (ty + 1 < patchH && fullMask[tp + patchW]) {
            tryCell(tp, tx, ty, nnfX[tp + patchW], nnfY[tp + patchW] - 1);
          }
        }

        let probes = 0;
        for (let rad = maxSearchRad; rad >= 2 && probes < 4; rad = Math.floor(rad / 2)) {
          const rx = nnfX[tp] + randInt(rad * 2 + 1) - rad;
          const ry = nnfY[tp] + randInt(rad * 2 + 1) - rad;
          tryCell(tp, tx, ty, rx, ry);
          probes += 1;
        }
      }
    }

    voteR.fill(0);
    voteG.fill(0);
    voteB.fill(0);
    voteW.fill(0);

    for (let ti = 0; ti < targetCount; ti += 1) {
      const tx = targetX[ti];
      const ty = targetY[ti];
      const tpCenter = targetP[ti];
      const sx = nnfX[tpCenter];
      const sy = nnfY[tpCenter];
      const w = 1 / (1 + nnfD[tpCenter] / 1200);

      for (let dy = -R; dy <= R; dy += 1) {
        const ny = ty + dy;
        if (ny < 0 || ny >= patchH) continue;
        const syRow = (sy + dy) * patchW;
        const tyRow = ny * patchW;
        for (let dx = -R; dx <= R; dx += 1) {
          const nx = tx + dx;
          if (nx < 0 || nx >= patchW) continue;
          const tp = tyRow + nx;
          if (!fullMask[tp]) continue;
          const spIdx = (syRow + (sx + dx)) * 4;
          voteR[tp] += origData[spIdx] * w;
          voteG[tp] += origData[spIdx + 1] * w;
          voteB[tp] += origData[spIdx + 2] * w;
          voteW[tp] += w;
        }
      }
    }

    for (let ti = 0; ti < targetCount; ti += 1) {
      const p = targetP[ti];
      if (voteW[p] > 0) {
        curR[p] = voteR[p] / voteW[p];
        curG[p] = voteG[p] / voteW[p];
        curB[p] = voteB[p] / voteW[p];
      }
    }
  }

  for (let ti = 0; ti < targetCount; ti += 1) {
    const p = targetP[ti];
    const pIdx = p * 4;
    if (innerDilateMask[p]) {
      patchData[pIdx] = Math.round(curR[p]);
      patchData[pIdx + 1] = Math.round(curG[p]);
      patchData[pIdx + 2] = Math.round(curB[p]);
    } else {
      patchData[pIdx] = Math.round(curR[p] * 0.78 + origData[pIdx] * 0.22);
      patchData[pIdx + 1] = Math.round(curG[p] * 0.78 + origData[pIdx + 1] * 0.22);
      patchData[pIdx + 2] = Math.round(curB[p] * 0.78 + origData[pIdx + 2] * 0.22);
    }
  }
}

function markExcludeRects(mask, patchW, patchH, excludeRects) {
  if (!Array.isArray(excludeRects)) return;
  excludeRects.forEach((er) => {
    if (!er) return;
    const ex0 = Math.max(0, Math.floor(er.x0));
    const ey0 = Math.max(0, Math.floor(er.y0));
    const ex1 = Math.min(patchW, Math.ceil(er.x1));
    const ey1 = Math.min(patchH, Math.ceil(er.y1));
    for (let y = ey0; y < ey1; y += 1) {
      const rowOff = y * patchW;
      for (let x = ex0; x < ex1; x += 1) {
        mask[rowOff + x] = 1;
      }
    }
  });
}

function computeNonBgPatternRatio(patchData, patchW, patchH, patchCoreMask, modeRgb, textColorRgb, excludeRects) {
  const total = patchW * patchH;
  const dilatedCore = dilateMask(patchCoreMask, patchW, patchH, 2);
  const excluded = new Uint8Array(total);
  markExcludeRects(excluded, patchW, patchH, excludeRects);

  const [mr, mg, mb] = modeRgb;
  const [tr, tg, tb] = textColorRgb;
  let validBgCount = 0;
  let patternCount = 0;

  for (let p = 0; p < total; p += 1) {
    if (dilatedCore[p] || excluded[p]) continue;
    const pIdx = p * 4;
    const r = patchData[pIdx];
    const g = patchData[pIdx + 1];
    const b = patchData[pIdx + 2];
    if (colorDist(r, g, b, tr, tg, tb) <= 55) continue;
    validBgCount += 1;
    if (colorDist(r, g, b, mr, mg, mb) >= 40) {
      patternCount += 1;
    }
  }

  return validBgCount > 0 ? patternCount / validBgCount : 0;
}

function inpaintTexturedStrokes(
  patchData,
  patchW,
  patchH,
  coreMask,
  innerX0,
  innerY0,
  innerW,
  innerH,
  textColorRgb,
  strokeDilate,
  opts = {}
) {
  const total = patchW * patchH;
  const origData = new Uint8ClampedArray(patchData);
  const patchMask = new Uint8Array(total);
  for (let ly = 0; ly < innerH; ly += 1) {
    const gy = innerY0 + ly;
    if (gy < 0 || gy >= patchH) continue;
    for (let lx = 0; lx < innerW; lx += 1) {
      const gx = innerX0 + lx;
      if (gx < 0 || gx >= patchW) continue;
      if (coreMask[ly * innerW + lx]) {
        patchMask[gy * patchW + gx] = 1;
      }
    }
  }

  const fullMask = dilateMask(patchMask, patchW, patchH, strokeDilate);
  const innerDilateMask = dilateMask(patchMask, patchW, patchH, Math.max(1, strokeDilate - 1));
  const invalidSeedMask = new Uint8Array(total);
  const [tr, tg, tb] = textColorRgb;

  markExcludeRects(invalidSeedMask, patchW, patchH, opts.excludeRects);

  for (let p = 0; p < total; p += 1) {
    if (fullMask[p]) continue;
    const pIdx = p * 4;
    if (colorDist(origData[pIdx], origData[pIdx + 1], origData[pIdx + 2], tr, tg, tb) <= 55) {
      invalidSeedMask[p] = 1;
    }
  }

  onionPeelHarmonicInpaint(patchData, patchW, patchH, fullMask, innerDilateMask, invalidSeedMask);

  if (hasDirectionalPattern(origData, patchW, patchH, fullMask, invalidSeedMask)) {
    const patchRadius = innerH >= 26 ? 3 : 2;
    localPatchMatchInpaint(
      patchData,
      origData,
      patchW,
      patchH,
      fullMask,
      innerDilateMask,
      invalidSeedMask,
      patchRadius
    );
  }
}

/**
 * Reconstruct background under text strokes using per-column top/bottom non-text border interpolation
 * and a feathered Chebyshev stroke mask (inspired by Photoshop Clone Stamp / Spot Healing).
 *
 * @param {Uint8ClampedArray} patchData
 * @param {number} patchW
 * @param {number} patchH
 * @param {{ x0: number, y0: number, x1: number, y1: number }} innerRect
 * @param {[number, number, number]} bgModeRgb
 * @param {{ strokeThreshold?: number, outlierThreshold?: number, dilateRadius?: number }} [opts]
 * @returns {Uint8ClampedArray}
 */
export function inpaintPatch(patchData, patchW, patchH, innerRect, bgModeRgb, opts = {}) {
  const strokeThreshold = opts.strokeThreshold ?? 18;
  const outlierThreshold = opts.outlierThreshold ?? 32;
  const dilateRadius = opts.dilateRadius ?? 2;
  const modeRgb = Array.isArray(bgModeRgb) && bgModeRgb.length >= 3 ? bgModeRgb : [255, 255, 255];

  const x0 = Math.max(0, Math.floor(innerRect.x0));
  const y0 = Math.max(0, Math.floor(innerRect.y0));
  const x1 = Math.min(patchW, Math.ceil(innerRect.x1));
  const y1 = Math.min(patchH, Math.ceil(innerRect.y1));
  const w = Math.max(1, x1 - x0);
  const h = Math.max(1, y1 - y0);

  const topRaw = new Array(w);
  const botRaw = new Array(w);
  const topStart = Math.max(0, y0 - 4);
  const topEnd = y0 - 1;
  const botStart = y1;
  const botEnd = Math.min(patchH - 1, y1 + 3);
  let missingCols = 0;

  for (let lx = 0; lx < w; lx += 1) {
    const gx = x0 + lx;
    let top =
      topStart <= topEnd
        ? sampleRowBorderColumn(patchData, patchW, gx, topStart, topEnd, modeRgb, outlierThreshold)
        : null;
    let bot =
      botStart <= botEnd
        ? sampleRowBorderColumn(patchData, patchW, gx, botStart, botEnd, modeRgb, outlierThreshold)
        : null;

    if (!top && !bot) missingCols += 1;
    if (!top && bot) top = [...bot];
    if (!bot && top) bot = [...top];
    topRaw[lx] = top;
    botRaw[lx] = bot;
  }

  const missingRatio = missingCols / w;
  if (Array.isArray(opts.textColorRgb) && opts.textColorRgb.length >= 3) {
    const textTolerance = opts.textTolerance ?? 78;
    const [tr, tg, tb] = opts.textColorRgb;
    const coreMask = new Uint8Array(w * h);
    let hasStroke = false;
    for (let ly = 0; ly < h; ly += 1) {
      const gy = y0 + ly;
      for (let lx = 0; lx < w; lx += 1) {
        const pIdx = (gy * patchW + (x0 + lx)) * 4;
        if (colorDist(patchData[pIdx], patchData[pIdx + 1], patchData[pIdx + 2], tr, tg, tb) <= textTolerance) {
          coreMask[ly * w + lx] = 1;
          hasStroke = true;
        }
      }
    }

    if (hasStroke) {
      let nonBgPatternRatio = 0;
      if (opts.isTexturedBg !== true && missingRatio <= 0.35) {
        const fullCoreMask = new Uint8Array(patchW * patchH);
        for (let ly = 0; ly < h; ly += 1) {
          const gy = y0 + ly;
          for (let lx = 0; lx < w; lx += 1) {
            if (coreMask[ly * w + lx]) fullCoreMask[gy * patchW + (x0 + lx)] = 1;
          }
        }
        nonBgPatternRatio = computeNonBgPatternRatio(
          patchData,
          patchW,
          patchH,
          fullCoreMask,
          modeRgb,
          opts.textColorRgb,
          opts.excludeRects
        );
      }

      if (opts.isTexturedBg === true || missingRatio > 0.35 || nonBgPatternRatio >= 0.04) {
        const strokeDilate = opts.dilateRadius ?? (h >= 28 ? 3 : 2);
        inpaintTexturedStrokes(patchData, patchW, patchH, coreMask, x0, y0, w, h, opts.textColorRgb, strokeDilate, opts);
        return patchData;
      }
    }
  }

  const topCol = smoothColumns3(fillMissingColumns(topRaw, modeRgb));
  const botCol = smoothColumns3(fillMissingColumns(botRaw, modeRgb));

  const bgEstR = new Float32Array(w * h);
  const bgEstG = new Float32Array(w * h);
  const bgEstB = new Float32Array(w * h);
  const mask = new Uint8Array(w * h);

  for (let ly = 0; ly < h; ly += 1) {
    const t = h > 1 ? ly / (h - 1) : 0.5;
    const gy = y0 + ly;
    for (let lx = 0; lx < w; lx += 1) {
      const mIdx = ly * w + lx;
      const bgr = topCol[lx][0] * (1 - t) + botCol[lx][0] * t;
      const bgg = topCol[lx][1] * (1 - t) + botCol[lx][1] * t;
      const bgb = topCol[lx][2] * (1 - t) + botCol[lx][2] * t;
      bgEstR[mIdx] = bgr;
      bgEstG[mIdx] = bgg;
      bgEstB[mIdx] = bgb;

      const pIdx = (gy * patchW + (x0 + lx)) * 4;
      const dist = colorDist(patchData[pIdx], patchData[pIdx + 1], patchData[pIdx + 2], bgr, bgg, bgb);
      if (dist >= strokeThreshold) {
        mask[mIdx] = 1;
      }
    }
  }

  applyDilatedStrokeFill(patchData, patchW, x0, y0, w, h, mask, bgEstR, bgEstG, bgEstB, dilateRadius);
  return patchData;
}

/**
 * Oriented variant of `inpaintPatch` for rotated text boxes: samples top/bottom borders
 * strictly parallel to `orientedBox.angle` so tilted borders and dividers stay untouched.
 *
 * @param {Uint8ClampedArray} patchData
 * @param {number} patchW
 * @param {number} patchH
 * @param {number} patchOriginX
 * @param {number} patchOriginY
 * @param {{ cx: number, cy: number, w: number, h: number, angle: number }} orientedBox
 * @param {number} pad
 * @param {[number, number, number]} bgModeRgb
 * @param {{ strokeThreshold?: number, outlierThreshold?: number, dilateRadius?: number }} [opts]
 * @returns {Uint8ClampedArray}
 */
export function inpaintOrientedPatch(
  patchData,
  patchW,
  patchH,
  patchOriginX,
  patchOriginY,
  orientedBox,
  pad,
  bgModeRgb,
  opts = {}
) {
  const strokeThreshold = opts.strokeThreshold ?? 18;
  const outlierThreshold = opts.outlierThreshold ?? 32;
  const dilateRadius = opts.dilateRadius ?? 2;
  const modeRgb = Array.isArray(bgModeRgb) && bgModeRgb.length >= 3 ? bgModeRgb : [255, 255, 255];

  const { cx, cy, w, h, angle } = orientedBox;
  const cosA = Math.cos(angle || 0);
  const sinA = Math.sin(angle || 0);
  const wHalf = w / 2 + pad;
  const hHalf = h / 2 + pad;
  const uLen = Math.max(1, Math.ceil(wHalf * 2));
  const [mr, mg, mb] = modeRgb;

  const sampleRotatedStrip = (u, vStart, vEnd) => {
    let sr = 0;
    let sg = 0;
    let sb = 0;
    let count = 0;
    for (let v = vStart; v <= vEnd; v += 1) {
      const gx = cx + u * cosA - v * sinA;
      const gy = cy + u * sinA + v * cosA;
      const lx = Math.round(gx - patchOriginX);
      const ly = Math.round(gy - patchOriginY);
      if (lx < 0 || lx >= patchW || ly < 0 || ly >= patchH) continue;
      const idx = (ly * patchW + lx) * 4;
      const r = patchData[idx];
      const g = patchData[idx + 1];
      const b = patchData[idx + 2];
      if (colorDist(r, g, b, mr, mg, mb) <= outlierThreshold) {
        sr += r;
        sg += g;
        sb += b;
        count += 1;
      }
    }
    return count > 0 ? [sr / count, sg / count, sb / count] : null;
  };

  const topRaw = new Array(uLen);
  const botRaw = new Array(uLen);
  let missingCols = 0;
  for (let iu = 0; iu < uLen; iu += 1) {
    const u = -wHalf + iu;
    let top = sampleRotatedStrip(u, -hHalf - 4, -hHalf - 1);
    let bot = sampleRotatedStrip(u, hHalf + 1, hHalf + 4);
    if (!top && !bot) missingCols += 1;
    if (!top && bot) top = [...bot];
    if (!bot && top) bot = [...top];
    topRaw[iu] = top;
    botRaw[iu] = bot;
  }

  const missingRatio = missingCols / uLen;
  if (Array.isArray(opts.textColorRgb) && opts.textColorRgb.length >= 3) {
    const textTolerance = opts.textTolerance ?? 78;
    const [tr, tg, tb] = opts.textColorRgb;
    const coreMask = new Uint8Array(patchW * patchH);
    const inOrientedBox = new Uint8Array(patchW * patchH);
    let hasStroke = false;
    for (let py = 0; py < patchH; py += 1) {
      const dy = patchOriginY + py - cy;
      for (let px = 0; px < patchW; px += 1) {
        const dx = patchOriginX + px - cx;
        const u = dx * cosA + dy * sinA;
        const v = -dx * sinA + dy * cosA;
        if (Math.abs(u) <= wHalf && Math.abs(v) <= hHalf) {
          const mIdx = py * patchW + px;
          inOrientedBox[mIdx] = 1;
          const pIdx = mIdx * 4;
          if (colorDist(patchData[pIdx], patchData[pIdx + 1], patchData[pIdx + 2], tr, tg, tb) <= textTolerance) {
            coreMask[mIdx] = 1;
            hasStroke = true;
          }
        }
      }
    }

    if (hasStroke) {
      const nonBgPatternRatio =
        opts.isTexturedBg !== true && missingRatio <= 0.35
          ? computeNonBgPatternRatio(
              patchData,
              patchW,
              patchH,
              coreMask,
              modeRgb,
              opts.textColorRgb,
              opts.excludeRects
            )
          : 0;

      if (opts.isTexturedBg === true || missingRatio > 0.35 || nonBgPatternRatio >= 0.04) {
        const strokeDilate = opts.dilateRadius ?? (h >= 28 ? 3 : 2);
        inpaintTexturedStrokes(patchData, patchW, patchH, coreMask, 0, 0, patchW, patchH, opts.textColorRgb, strokeDilate, opts);
        return patchData;
      }
    }
  }

  const topCol = smoothColumns3(fillMissingColumns(topRaw, modeRgb));
  const botCol = smoothColumns3(fillMissingColumns(botRaw, modeRgb));

  const totalPx = patchW * patchH;
  const bgEstR = new Float32Array(totalPx);
  const bgEstG = new Float32Array(totalPx);
  const bgEstB = new Float32Array(totalPx);
  const mask = new Uint8Array(totalPx);

  for (let py = 0; py < patchH; py += 1) {
    const dy = patchOriginY + py - cy;
    for (let px = 0; px < patchW; px += 1) {
      const dx = patchOriginX + px - cx;
      const u = dx * cosA + dy * sinA;
      const v = -dx * sinA + dy * cosA;

      const iu = Math.max(0, Math.min(uLen - 1, Math.round(u + wHalf)));
      const t = hHalf > 0 ? Math.max(0, Math.min(1, (v + hHalf) / (2 * hHalf))) : 0.5;
      const bgr = topCol[iu][0] * (1 - t) + botCol[iu][0] * t;
      const bgg = topCol[iu][1] * (1 - t) + botCol[iu][1] * t;
      const bgb = topCol[iu][2] * (1 - t) + botCol[iu][2] * t;

      const mIdx = py * patchW + px;
      bgEstR[mIdx] = bgr;
      bgEstG[mIdx] = bgg;
      bgEstB[mIdx] = bgb;

      if (Math.abs(u) <= wHalf && Math.abs(v) <= hHalf) {
        const pIdx = mIdx * 4;
        if (colorDist(patchData[pIdx], patchData[pIdx + 1], patchData[pIdx + 2], bgr, bgg, bgb) >= strokeThreshold) {
          mask[mIdx] = 1;
        }
      }
    }
  }

  applyDilatedStrokeFill(patchData, patchW, 0, 0, patchW, patchH, mask, bgEstR, bgEstG, bgEstB, dilateRadius);
  return patchData;
}

