/**
 * Wrap text into lines fitting within maxWidth using the provided measure function.
 * Keeps ASCII alphanumeric tokens together unless a single token exceeds maxWidth.
 *
 * @param {(str: string, fontSize: number) => number} measure
 * @param {string} text
 * @param {number} maxWidth
 * @param {number} fontSize
 * @returns {string[]}
 */
export function wrapText(measure, text, maxWidth, fontSize) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];

  const tokens = cleaned.match(/[A-Za-z0-9@#._%+-]+|\s+|./g) || [cleaned];
  const lines = [];
  let current = '';

  const pushCurrent = () => {
    if (current.trim().length > 0) {
      lines.push(current.trimEnd());
    }
    current = '';
  };

  for (const token of tokens) {
    if (!current && /^\s+$/.test(token)) {
      continue;
    }

    const candidate = current + token;
    if (measure(candidate, fontSize) <= maxWidth) {
      current = candidate;
      continue;
    }

    if (current) {
      pushCurrent();
      if (/^\s+$/.test(token)) {
        continue;
      }
    }

    if (measure(token, fontSize) <= maxWidth) {
      current = token;
      continue;
    }

    // Token itself is wider than maxWidth: split character-by-character.
    for (const ch of token) {
      const next = current + ch;
      if (current && measure(next, fontSize) > maxWidth) {
        pushCurrent();
        current = ch;
      } else {
        current = next;
      }
    }
  }

  pushCurrent();
  return lines.length > 0 ? lines : [cleaned];
}

/**
 * Fit text inside (boxW, boxH) by shrinking fontSize from min(maxFont, boxH * 0.85) down to minFont.
 *
 * @param {(str: string, fontSize: number) => number} measure
 * @param {string} text
 * @param {number} boxW
 * @param {number} boxH
 * @param {{ maxFont?: number, minFont?: number, lineHeight?: number }} [opts]
 * @returns {{ fontSize: number, lines: string[] }}
 */
export function fitTextInBox(measure, text, boxW, boxH, opts = {}) {
  const maxFont = opts.maxFont ?? Math.round(boxH * 0.9);
  const minFont = opts.minFont ?? 8;
  const lineHeight = opts.lineHeight ?? 1.2;

  const startFont = opts.preferredFont
    ? Math.max(minFont, Math.min(maxFont, Math.round(opts.preferredFont)))
    : Math.max(minFont, Math.floor(Math.min(maxFont, boxH * 0.85)));
  const safeW = Math.max(8, boxW);
  const safeH = Math.max(minFont * lineHeight, boxH);

  for (let fontSize = startFont; fontSize >= minFont; fontSize -= 1) {
    const lines = wrapText(measure, text, safeW, fontSize);
    const totalH = lines.length * fontSize * lineHeight;
    const allFitWidth = lines.every((line) => measure(line, fontSize) <= safeW);
    if (totalH <= safeH * 1.15 && allFitWidth) {
      return { fontSize, lines };
    }
  }

  return {
    fontSize: minFont,
    lines: wrapText(measure, text, safeW, minFont)
  };
}

function medianNumber(values) {
  if (!values || values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/**
 * Compute upscaling factor (1..3) so low-resolution images are upscaled for clearer Tesseract OCR.
 *
 * @param {number} width
 * @param {number} height
 * @returns {number}
 */
export function computeOcrScale(width, height) {
  const maxDim = Math.max(width || 0, height || 0);
  if (maxDim > 0 && maxDim < 1100) {
    return Math.min(3, Math.max(1, Math.ceil(1200 / maxDim)));
  }
  return 1;
}

function scaleBbox(bbox, scale) {
  if (!bbox) return bbox;
  return {
    x0: bbox.x0 / scale,
    y0: bbox.y0 / scale,
    x1: bbox.x1 / scale,
    y1: bbox.y1 / scale
  };
}

/**
 * Scale Tesseract block/paragraph/line/word bounding boxes back to original image coordinates.
 *
 * @param {Array} blocks
 * @param {number} scale
 * @returns {Array}
 */
export function scaleBlocks(blocks, scale) {
  if (!scale || scale === 1) return blocks || [];
  return (blocks || []).map((block) => ({
    ...block,
    bbox: scaleBbox(block.bbox, scale),
    paragraphs: (block.paragraphs || []).map((para) => ({
      ...para,
      bbox: scaleBbox(para.bbox, scale),
      lines: (para.lines || []).map((line) => ({
        ...line,
        bbox: scaleBbox(line.bbox, scale),
        words: (line.words || []).map((word) => ({
          ...word,
          bbox: scaleBbox(word.bbox, scale)
        }))
      }))
    }))
  }));
}

/**
 * Remove low-confidence single-character junk tokens and outlier-height border artifacts from OCR words.
 *
 * @param {Array} words
 * @returns {Array}
 */
export function filterNoiseWords(words) {
  const cleaned = (words || []).filter((w) => {
    if (!w || !w.bbox) return false;
    const text = String(w.text || '').trim();
    if (!text) return false;
    if (text.length === 1 && !/^[aAI0-9]$/.test(text) && (typeof w.confidence === 'number' ? w.confidence : 0) < 75) {
      return false;
    }
    return true;
  });

  if (cleaned.length < 2) return cleaned;

  const medH = medianNumber(cleaned.map((w) => Math.max(0, w.bbox.y1 - w.bbox.y0)));
  if (medH <= 0) return cleaned;

  return cleaned.filter((w) => {
    const h = w.bbox.y1 - w.bbox.y0;
    return h >= 3 && h <= medH * 2.2;
  });
}

/**
 * Compute target Chinese font size matching the detected ink height / word bbox height.
 *
 * @param {{ inkHeight?: number, medianWordHeight?: number, bboxH?: number }} metrics
 * @returns {number}
 */
export function computeMatchedFontSize({ inkHeight = 0, medianWordHeight = 0, bboxH = 0 } = {}) {
  const target =
    inkHeight >= 6
      ? Math.round(inkHeight * 1.08)
      : Math.round((medianWordHeight || bboxH || 14) * 0.85);
  const cap = Math.max(
    12,
    Math.round(Math.min((bboxH || 20) * 1.15, (medianWordHeight || bboxH || 20) * 1.25))
  );
  return Math.max(10, Math.min(cap, target));
}

/**
 * Split a line's words into horizontal sub-groups when adjacent words have a wide gap
 * (e.g. two columns on the same horizontal row).
 *
 * @param {Array<{ text: string, bbox: { x0: number, y0: number, x1: number, y1: number }, confidence?: number }>} words
 * @param {number} lineHeight
 * @returns {Array<{ text: string, bbox: { x0: number, y0: number, x1: number, y1: number }, words: Array, medianWordHeight: number }>}
 */
export function splitLineByGaps(words, lineHeight) {
  const valid = (words || [])
    .filter((w) => w && w.bbox && String(w.text || '').trim().length > 0)
    .slice()
    .sort((a, b) => a.bbox.x0 - b.bbox.x0);

  if (valid.length === 0) return [];

  const gapThreshold = Math.max((lineHeight || 16) * 2.0, 24);
  const groups = [];
  let curGroup = [valid[0]];

  for (let i = 1; i < valid.length; i += 1) {
    const prev = valid[i - 1];
    const next = valid[i];
    if (next.bbox.x0 - prev.bbox.x1 > gapThreshold) {
      groups.push(curGroup);
      curGroup = [next];
    } else {
      curGroup.push(next);
    }
  }
  groups.push(curGroup);

  return groups.map((group) => ({
    text: group
      .map((w) => String(w.text || '').trim())
      .filter(Boolean)
      .join(' '),
    bbox: {
      x0: Math.min(...group.map((w) => w.bbox.x0)),
      y0: Math.min(...group.map((w) => w.bbox.y0)),
      x1: Math.max(...group.map((w) => w.bbox.x1)),
      y1: Math.max(...group.map((w) => w.bbox.y1))
    },
    words: group,
    medianWordHeight: medianNumber(group.map((w) => Math.max(1, w.bbox.y1 - w.bbox.y0)))
  }));
}

const PURE_NUMBER_OR_RATING_RE = /^[\s$€£¥%+\-–—.,:/()0-9kKmMbB]+$/;

/**
 * Convert esearch-ocr / PaddleOCR polygon detections into normalized region objects.
 *
 * @param {{ src?: Array } | Array} ocrResult
 * @param {number} imgW
 * @param {number} imgH
 * @returns {Array<{ text: string, confidence: number, medianWordHeight: number, bbox: { x0: number, y0: number, x1: number, y1: number }, eraseRects: Array }>}
 */
export function normalizePaddleOcrRegions(ocrResult, imgW, imgH) {
  const rawItems = Array.isArray(ocrResult)
    ? ocrResult
    : Array.isArray(ocrResult?.src)
      ? ocrResult.src
      : [];
  const safeW = Math.max(1, imgW || 1);
  const safeH = Math.max(1, imgH || 1);
  const imgArea = safeW * safeH;
  const regions = [];

  rawItems.forEach((item) => {
    if (!item || !Array.isArray(item.box) || item.box.length < 4) return;
    const text = String(item.text || '')
      .replace(/\s+/g, ' ')
      .trim();
    const nonSpace = text.replace(/\s+/g, '');
    if (nonSpace.length < 2) return;

    const rawMean = typeof item.mean === 'number' ? item.mean : 1;
    const confidence = rawMean <= 1 ? rawMean * 100 : rawMean;
    if (confidence < 55) return;

    if (PURE_NUMBER_OR_RATING_RE.test(nonSpace)) return;

    const xs = item.box.map((p) => Number(p[0]) || 0);
    const ys = item.box.map((p) => Number(p[1]) || 0);
    const x0 = Math.max(0, Math.min(safeW, Math.min(...xs)));
    const y0 = Math.max(0, Math.min(safeH, Math.min(...ys)));
    const x1 = Math.max(0, Math.min(safeW, Math.max(...xs)));
    const y1 = Math.max(0, Math.min(safeH, Math.max(...ys)));
    const bboxW = x1 - x0;
    const bboxH = y1 - y0;

    if (bboxW < 6 || bboxH < 6) return;
    if (bboxH > safeH * 0.22 || bboxW * bboxH > imgArea * 0.25) return;

    const bbox = { x0, y0, x1, y1 };
    regions.push({
      text,
      confidence,
      medianWordHeight: bboxH,
      bbox,
      eraseRects: [{ ...bbox }]
    });
  });

  return regions;
}

