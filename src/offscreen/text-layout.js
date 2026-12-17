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
 * Re-balance multi-line wraps (similar to CSS `text-wrap: balance`) via binary search
 * so lines have more uniform visual widths and avoid 1-2 char orphan lines.
 *
 * @param {(str: string, fontSize: number) => number} measure
 * @param {string} text
 * @param {number} maxWidth
 * @param {number} fontSize
 * @returns {string[]}
 */
export function balanceWrapLines(measure, text, maxWidth, fontSize) {
  const base = wrapText(measure, text, maxWidth, fontSize);
  if (base.length <= 1) return base;

  let lo = Math.max(fontSize, Math.floor(maxWidth / base.length));
  let hi = maxWidth;
  let bestWidth = maxWidth;

  for (let i = 0; i < 6 && lo <= hi; i += 1) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = wrapText(measure, text, mid, fontSize);
    if (candidate.length <= base.length) {
      bestWidth = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }

  return wrapText(measure, text, bestWidth, fontSize);
}

/**
 * Fit text inside (boxW, boxH) by shrinking fontSize from min(maxFont, boxH * 0.85) down to minFont.
 *
 * @param {(str: string, fontSize: number) => number} measure
 * @param {string} text
 * @param {number} boxW
 * @param {number} boxH
 * @param {{ maxFont?: number, minFont?: number, lineHeight?: number, preferredFont?: number }} [opts]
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
      if (lines.length >= 2) {
        const balanced = balanceWrapLines(measure, text, safeW, fontSize);
        const balH = balanced.length * fontSize * lineHeight;
        const balFitW = balanced.every((line) => measure(line, fontSize) <= safeW);
        if (balH <= safeH * 1.15 && balFitW) {
          return { fontSize, lines: balanced };
        }
      }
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
 * Compute target Chinese font size matching the detected glyph ink/core height and word bbox height.
 *
 * @param {{ inkHeight?: number, coreHeight?: number, medianWordHeight?: number, bboxH?: number, text?: string }} metrics
 * @returns {number}
 */
export function computeMatchedFontSize({
  inkHeight = 0,
  coreHeight = 0,
  medianWordHeight = 0,
  bboxH = 0,
  text = ''
} = {}) {
  let target;
  if (inkHeight >= 4) {
    if (coreHeight >= 3 && coreHeight <= inkHeight) {
      target = Math.round(inkHeight * 0.55 + coreHeight * 0.45);
    } else {
      const hasLower = /[a-z]/.test(String(text || ''));
      target = Math.round(inkHeight * (hasLower ? 0.82 : 0.9));
    }
  } else {
    target = Math.round((medianWordHeight || bboxH || 14) * 0.74);
  }

  const refCandidates = [bboxH, medianWordHeight].filter((v) => typeof v === 'number' && v > 0);
  const effectiveRef = refCandidates.length > 0 ? Math.min(...refCandidates) : 14;
  const cap = Math.max(6, Math.round(effectiveRef * 1.02));
  return Math.max(5, Math.min(cap, target));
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

const CODE_HTML_TAG_RE = /<\/?[A-Za-z][A-Za-z0-9_-]*[\s/>]/;
const CODE_KEYWORD_RE =
  /^\s*(@using|@import|import\s+|export\s+|const\s+|let\s+|var\s+|function\s+|class\s+|def\s+|public\s+|private\s+|return\s+)/;
const CODE_SYNTAX_RE = /[{}();]{2,}|=>|===|!==|\$\{/;
const CODE_METHOD_CHAIN_RE = /[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*\(/;

/**
 * Heuristic detector for source code / markup lines so code screenshots are not mangled by translation.
 *
 * @param {string} text
 * @returns {boolean}
 */
export function isLikelyCodeLine(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  return (
    CODE_HTML_TAG_RE.test(s) ||
    CODE_KEYWORD_RE.test(s) ||
    CODE_SYNTAX_RE.test(s) ||
    CODE_METHOD_CHAIN_RE.test(s)
  );
}

/**
 * Deterministic OCR cleanup (e.g. "Al" misread in English/tech phrases -> "AI").
 *
 * @param {string} text
 * @returns {string}
 */
export function postProcessOcrText(text) {
  return String(text || '')
    .replace(
      /\bAl(?=\s+(?:news|tools?|models?|agents?|apps?|workforce|systems?|powered|workflow|is|are|will|can|for|in|on|with|to|and|or)\b|-powered)/g,
      'AI'
    )
    .replace(
      /(\b(?:about|reads?|reading|with|for|using|build|building|of|in|on|know|knows|learn|into)\s+)Al\b/gi,
      '$1AI'
    );
}

/**
 * Normalize translated Chinese typography: strip extra spaces inside CJK quotes/brackets/punctuation
 * and add clean Pangu spacing between CJK characters and ASCII alphanumeric tokens.
 *
 * @param {string} text
 * @returns {string}
 */
export function formatTranslatedChinese(text) {
  return String(text || '')
    .replace(/“\s+/g, '“')
    .replace(/\s+”/g, '”')
    .replace(/（\s+/g, '（')
    .replace(/\s+）/g, '）')
    .replace(/【\s+/g, '【')
    .replace(/\s+】/g, '】')
    .replace(/\s+([，。！？；：、])/g, '$1')
    .replace(/([\u4e00-\u9fff])([A-Za-z0-9])/g, '$1 $2')
    .replace(/([A-Za-z0-9])([\u4e00-\u9fff])/g, '$1 $2')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

const PURE_NUMBER_OR_RATING_RE = /^[\s$€£¥%+\-–—.,:/()0-9kKmMbB]+$/;
const DOMAIN_OR_HANDLE_RE =
  /^(?:https?:\/\/)?(?:www\.)?[A-Za-z0-9-]+\.(?:com|io|ai|org|net|co|dev|app)(?:\/[^\s]*)?$|^@[A-Za-z0-9_.-]{2,}$/i;
const DATE_PHRASE_RE =
  /^\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*(?:\s+\d{2,4})?$/i;

/**
 * Compute center, width, height, and head-to-tail tilt angle (in radians) from a 4-point polygon.
 *
 * @param {Array<[number, number]>} box
 * @returns {{ cx: number, cy: number, w: number, h: number, angle: number, startY: number, endY: number }}
 */
export function computeOrientedBoxFromPolygon(box) {
  const p0 = box?.[0] || [0, 0];
  const p1 = box?.[1] || [0, 0];
  const p2 = box?.[2] || [0, 0];
  const p3 = box?.[3] || [0, 0];

  const leftMidX = ((Number(p0[0]) || 0) + (Number(p3[0]) || 0)) / 2;
  const leftMidY = ((Number(p0[1]) || 0) + (Number(p3[1]) || 0)) / 2;
  const rightMidX = ((Number(p1[0]) || 0) + (Number(p2[0]) || 0)) / 2;
  const rightMidY = ((Number(p1[1]) || 0) + (Number(p2[1]) || 0)) / 2;

  const dx = rightMidX - leftMidX;
  const dy = rightMidY - leftMidY;
  const w = Math.max(1, Math.hypot(dx, dy));
  const leftH = Math.hypot((Number(p3[0]) || 0) - (Number(p0[0]) || 0), (Number(p3[1]) || 0) - (Number(p0[1]) || 0));
  const rightH = Math.hypot((Number(p2[0]) || 0) - (Number(p1[0]) || 0), (Number(p2[1]) || 0) - (Number(p1[1]) || 0));
  const h = Math.max(1, (leftH + rightH) / 2);

  const rad = Math.atan2(dy, dx);
  const deg = Math.abs((rad * 180) / Math.PI);
  const angle = deg >= 0.8 && deg <= 38 && Math.abs(dy) >= 1.5 ? rad : 0;

  return {
    cx: (leftMidX + rightMidX) / 2,
    cy: (leftMidY + rightMidY) / 2,
    w,
    h,
    angle,
    startY: leftMidY,
    endY: rightMidY
  };
}

const NON_BRAND_PROPER_NOUNS = new Set([
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
  'september', 'october', 'november', 'december',
  'asia', 'europe', 'africa', 'america', 'americas', 'australia', 'global', 'world',
  'north', 'south', 'east', 'west',
  'english', 'chinese', 'japanese', 'korean', 'french', 'german', 'spanish',
  'today', 'tomorrow'
]);

/**
 * Extract mid-sentence capitalized proper nouns (e.g. brand names like Bel, Ogilvy, Kimi)
 * from multi-word sentence regions so standalone brand marks elsewhere in the image are skipped.
 *
 * @param {Array<{ text?: string }>} regions
 * @returns {Set<string>}
 */
export function extractProperNounBrands(regions) {
  const brands = new Set();
  (regions || []).forEach((region) => {
    const raw = String(region?.text || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!raw || !/[a-z]/.test(raw)) return;
    const words = raw.split(/\s+/).filter(Boolean);
    if (words.length < 4) return;

    const alphaTokens = words
      .map((w) => w.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, ''))
      .filter((w) => /^[A-Za-z]+$/.test(w));
    if (alphaTokens.length < 4) return;

    const lowerStartCount = alphaTokens.filter((w) => /^[a-z]/.test(w)).length;
    // Exclude Title-Case headings where most words start uppercase
    if (lowerStartCount / alphaTokens.length < 0.4) return;

    for (let i = 1; i < words.length; i += 1) {
      const prevRaw = words[i - 1];
      if (/[.!?:;—–]$/.test(prevRaw)) continue;

      const cleaned = words[i]
        .replace(/^["'“‘(\[]+/, '')
        .replace(/['’]s$/i, '')
        .replace(/[.,!?:;"”’)\]]+$/, '');
      if (!/^[A-Z][a-zA-Z]{1,14}$/.test(cleaned) || !/[a-z]/.test(cleaned)) continue;

      const lower = cleaned.toLowerCase();
      if (!NON_BRAND_PROPER_NOUNS.has(lower)) {
        brands.add(lower);
      }
    }
  });
  return brands;
}

/**
 * Determine whether a region has an aligned horizontal or stacked vertical sibling nearby.
 * Used to distinguish compact tabular/grid labels from isolated brand emblems or scene noise.
 *
 * @param {{ bbox?: { x0: number, y0: number, x1: number, y1: number }, orientedBox?: { h?: number } }} region
 * @param {Array} allRegions
 * @param {{ x0: number, y0: number, x1: number, y1: number }|null} [excludeBounds]
 * @returns {boolean}
 */
export function hasAlignedTextSibling(region, allRegions, excludeBounds = null) {
  const bA = region?.bbox;
  if (!bA) return false;
  const hA = region.orientedBox?.h || Math.max(1, bA.y1 - bA.y0);
  const cyA = (bA.y0 + bA.y1) / 2;

  return (allRegions || []).some((other) => {
    if (!other || other === region || !other.bbox) return false;
    const bB = other.bbox;
    const ox = (bB.x0 + bB.x1) / 2;
    const oy = (bB.y0 + bB.y1) / 2;
    if (
      excludeBounds &&
      ox >= excludeBounds.x0 &&
      ox <= excludeBounds.x1 &&
      oy >= excludeBounds.y0 &&
      oy <= excludeBounds.y1
    ) {
      return false;
    }

    const hB = other.orientedBox?.h || Math.max(1, bB.y1 - bB.y0);
    const ratio = Math.max(hA, hB) / Math.max(1, Math.min(hA, hB));
    if (ratio > 1.45) return false;

    const cyB = (bB.y0 + bB.y1) / 2;
    const sameRow =
      Math.abs(cyA - cyB) <= Math.min(hA, hB) * 0.6 &&
      Math.max(bB.x0 - bA.x1, bA.x0 - bB.x1) >= -12 &&
      Math.max(bB.x0 - bA.x1, bA.x0 - bB.x1) <= Math.max(hA, hB) * 5;
    if (sameRow) return true;

    const horizOverlap = Math.min(bA.x1, bB.x1) - Math.max(bA.x0, bB.x0);
    const alignedCol = horizOverlap > 0 || Math.abs(bA.x0 - bB.x0) <= 16;
    const vGap = Math.max(bB.y0 - bA.y1, bA.y0 - bB.y1);
    return alignedCol && vGap >= -4 && vGap <= Math.max(hA, hB) * 1.8;
  });
}

/**
 * Detect brand LOGO / watermark / domain / handle tokens that should remain untranslated.
 *
 * @param {string} text
 * @param {{ x0: number, y0: number, x1: number, y1: number }} bbox
 * @param {number} imgW
 * @param {number} imgH
 * @param {{ hasAdjacentGraphic?: boolean, properNounBrands?: Set<string>, inCompactBadge?: boolean, isSceneNoise?: boolean }} [opts]
 * @returns {boolean}
 */
export function isLikelyLogoOrBrandText(text, bbox, imgW, imgH, opts = {}) {
  const s = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  const nonSpace = s.replace(/\s+/g, '');
  if (!nonSpace) return false;

  const words = s.split(/\s+/).filter(Boolean);
  if (words.length <= 2 && DOMAIN_OR_HANDLE_RE.test(nonSpace)) {
    return true;
  }

  if (opts.isSceneNoise === true) {
    return true;
  }

  const cleanWords = words
    .map((w) => w.replace(/[.·®™©]+$/g, '').replace(/^[.·]+/, ''))
    .filter(Boolean);

  if (!/[?!,;:]/.test(s) && !DATE_PHRASE_RE.test(s) && cleanWords.length > 0) {
    if (
      cleanWords.length === 1 &&
      cleanWords[0].length <= 18 &&
      (/[a-z][A-Z]/.test(cleanWords[0]) || /[™®©]/.test(s))
    ) {
      return true;
    }
    if (
      cleanWords.length === 2 &&
      nonSpace.length <= 18 &&
      cleanWords.every((w) => /[a-z][A-Z]/.test(w) || /[™®©]/.test(w))
    ) {
      return true;
    }
    if (
      opts.properNounBrands instanceof Set &&
      cleanWords.length === 1 &&
      cleanWords[0].length >= 2 &&
      cleanWords[0].length <= 15 &&
      opts.properNounBrands.has(cleanWords[0].toLowerCase())
    ) {
      return true;
    }
    if (opts.inCompactBadge === true && cleanWords.length <= 2 && nonSpace.length <= 14) {
      return true;
    }
  }

  if (!bbox) return false;
  const safeW = Math.max(1, imgW || 1);
  const safeH = Math.max(1, imgH || 1);
  const cx = (bbox.x0 + bbox.x1) / 2;
  const inTopCorner = bbox.y1 <= safeH * 0.18 && (cx <= safeW * 0.28 || cx >= safeW * 0.72);
  const inBottomCorner = bbox.y0 >= safeH * 0.85 && (cx <= safeW * 0.28 || cx >= safeW * 0.72);

  if (
    (inTopCorner || inBottomCorner) &&
    words.length <= 2 &&
    nonSpace.length <= 18 &&
    !/[?!,;:]/.test(s) &&
    !DATE_PHRASE_RE.test(s)
  ) {
    if (/[a-z][A-Z]/.test(s) || /[™®]/.test(s) || opts.hasAdjacentGraphic === true) {
      return true;
    }
  }

  return false;
}

const COMMON_ALLCAPS_WORDS = new Set([
  'IN', 'ON', 'AT', 'TO', 'OF', 'BY', 'OR', 'AS', 'IS', 'IT', 'BE', 'AN', 'NO', 'SO',
  'IF', 'WE', 'US', 'MY', 'DO', 'GO', 'UP', 'HE', 'ME',
  'THE', 'AND', 'FOR', 'NOT', 'BUT', 'ARE', 'WAS', 'ALL', 'ANY', 'CAN', 'DID', 'GET',
  'GOT', 'HAD', 'HAS', 'HER', 'HIS', 'HOW', 'ITS', 'LET', 'MAY', 'NEW', 'NOR', 'NOW',
  'OFF', 'OLD', 'ONE', 'OUR', 'OUT', 'OWN', 'PER', 'PUT', 'RUN', 'SAW', 'SAY', 'SEE',
  'SET', 'SHE', 'TOO', 'TOP', 'TWO', 'USE', 'WAY', 'WHO', 'WHY', 'YOU', 'YET'
]);

/**
 * Convert ALL-CAPS English text into natural sentence case before sending to MT,
 * while preserving short uppercase acronyms (e.g. CDS, CTV, ITV, FAQ, AI) and alphanumeric codes.
 */
export function normalizeAllCapsForTranslation(text) {
  const s = String(text || '');
  if (!/[A-Z]/.test(s) || /[a-z]/.test(s)) {
    return s;
  }

  let atSentenceStart = true;
  return s.replace(/[A-Za-z0-9]+(?:'[A-Za-z0-9]+)*/g, (token, offset) => {
    // Check punctuation between previous end and current offset? Handled via simple lookback slice.
    if (offset > 0) {
      const prevChar = s[offset - 1];
      if (prevChar === '.' || prevChar === '!' || prevChar === '?' || prevChar === '\n') {
        atSentenceStart = true;
      }
    }

    // Preserve pure numbers or mixed alphanumeric codes (e.g. 3D, BREACH10DEC, B2B)
    if (/\d/.test(token)) {
      atSentenceStart = false;
      return token;
    }

    const [base, suffix] = token.split("'");
    const isLongWord = base.length >= 4;
    const isCommonShort = COMMON_ALLCAPS_WORDS.has(base);

    if (!isLongWord && !isCommonShort) {
      atSentenceStart = false;
      return token;
    }

    const lowerBase = base.toLowerCase();
    const casedBase = atSentenceStart
      ? lowerBase[0].toUpperCase() + lowerBase.slice(1)
      : lowerBase;
    atSentenceStart = false;
    return suffix ? `${casedBase}'${suffix.toLowerCase()}` : casedBase;
  });
}

/**
 * Convert esearch-ocr / PaddleOCR polygon detections into normalized region objects.
 *
 * @param {{ src?: Array } | Array} ocrResult
 * @param {number} imgW
 * @param {number} imgH
 * @returns {Array<{ text: string, confidence: number, medianWordHeight: number, angle: number, orientedBox: object, bbox: { x0: number, y0: number, x1: number, y1: number }, eraseRects: Array }>}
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
    const alnumCount = (nonSpace.match(/[A-Za-z0-9]/g) || []).length;
    const minConf = alnumCount >= 3 ? 45 : 55;
    if (confidence < minConf) return;

    if (PURE_NUMBER_OR_RATING_RE.test(nonSpace)) return;
    if (isLikelyCodeLine(text)) return;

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
    if (isLikelyLogoOrBrandText(text, bbox, safeW, safeH)) return;

    const orientedBox = computeOrientedBoxFromPolygon(item.box);
    regions.push({
      text,
      confidence,
      medianWordHeight: orientedBox.h,
      angle: orientedBox.angle,
      orientedBox,
      bbox,
      eraseRects: [{ ...bbox, orientedBox }]
    });
  });

  return regions;
}

/**
 * Infer visual text alignment ('left' | 'center' | 'right') and paragraph groupId
 * for each detected region based on stacked-line geometry, tilt consistency, and divider guard.
 *
 * @param {Array<{ bbox: { x0: number, y0: number, x1: number, y1: number }, medianWordHeight?: number, inkHeight?: number, angle?: number, orientedBox?: object }>} regions
 * @param {number} imgW
 * @param {{ canMerge?: (a: object, b: object) => boolean }} [opts]
 * @returns {Array}
 */
export function inferRegionAlignments(regions, imgW, opts = {}) {
  const list = regions || [];
  const safeW = Math.max(1, imgW || 1);
  if (list.length === 0) return list;

  const indices = list
    .map((r, idx) => ({ r, idx }))
    .filter(({ r }) => r && r.bbox)
    .sort((a, b) => a.r.bbox.y0 - b.r.bbox.y0 || a.r.bbox.x0 - b.r.bbox.x0)
    .map(({ idx }) => idx);

  const visited = new Set();
  const groups = [];
  const canMerge = typeof opts.canMerge === 'function' ? opts.canMerge : null;

  for (let i = 0; i < indices.length; i += 1) {
    const startIdx = indices[i];
    if (visited.has(startIdx)) continue;
    visited.add(startIdx);
    const group = [startIdx];

    let cur = list[startIdx];
    for (let j = i + 1; j < indices.length; j += 1) {
      const nextIdx = indices[j];
      if (visited.has(nextIdx)) continue;
      const next = list[nextIdx];

      const prevAngle = cur.angle || 0;
      const nextAngle = next.angle || 0;
      if (Math.abs(prevAngle - nextAngle) > 0.055) continue;

      const prevH = cur.orientedBox?.h || Math.max(1, cur.bbox.y1 - cur.bbox.y0);
      const nextH = next.orientedBox?.h || Math.max(1, next.bbox.y1 - next.bbox.y0);
      let gap;
      if (cur.orientedBox && next.orientedBox && (Math.abs(prevAngle) >= 0.014 || Math.abs(nextAngle) >= 0.014)) {
        const avgA = (prevAngle + nextAngle) / 2;
        const perpDist =
          -(next.orientedBox.cx - cur.orientedBox.cx) * Math.sin(avgA) +
          (next.orientedBox.cy - cur.orientedBox.cy) * Math.cos(avgA);
        gap = perpDist - (prevH + nextH) / 2;
      } else {
        gap = next.bbox.y0 - cur.bbox.y1;
      }

      const overlap = Math.min(cur.bbox.x1, next.bbox.x1) - Math.max(cur.bbox.x0, next.bbox.x0);
      const heightRatio = nextH / prevH;

      if (
        gap >= -Math.min(prevH, nextH) * 0.25 &&
        gap <= Math.max(prevH, nextH) * 0.95 &&
        overlap > 0 &&
        heightRatio >= 0.78 &&
        heightRatio <= 1.28 &&
        (!canMerge || canMerge(cur, next))
      ) {
        visited.add(nextIdx);
        group.push(nextIdx);
        cur = next;
      }
    }

    groups.push(group);
  }

  groups.forEach((group, gIndex) => {
    if (group.length >= 2) {
      const avgA =
        group.reduce((sum, idx) => sum + (list[idx].angle || 0), 0) / group.length;
      const useRotated = Math.abs(avgA) >= 0.014;
      const cosA = Math.cos(avgA);
      const sinA = Math.sin(avgA);

      const uLefts = [];
      const uCenters = [];
      const uRights = [];
      group.forEach((idx) => {
        const r = list[idx];
        const ob = r.orientedBox;
        if (useRotated && ob) {
          const uMid = ob.cx * cosA + ob.cy * sinA;
          uLefts.push(uMid - ob.w / 2);
          uCenters.push(uMid);
          uRights.push(uMid + ob.w / 2);
        } else {
          uLefts.push(r.bbox.x0);
          uCenters.push((r.bbox.x0 + r.bbox.x1) / 2);
          uRights.push(r.bbox.x1);
        }
      });

      const leftSpread = Math.max(...uLefts) - Math.min(...uLefts);
      const centerSpread = Math.max(...uCenters) - Math.min(...uCenters);
      const rightSpread = Math.max(...uRights) - Math.min(...uRights);

      let align = 'left';
      if (leftSpread >= 8 && centerSpread <= leftSpread * 0.6 && centerSpread <= rightSpread * 0.6) {
        align = 'center';
      } else if (leftSpread >= 8 && rightSpread <= leftSpread * 0.6) {
        align = 'right';
      }

      group.forEach((idx) => {
        list[idx].align = align;
        list[idx].groupId = gIndex;
      });
    } else {
      const idx = group[0];
      const b = list[idx].bbox;
      const boxW = Math.max(1, b.x1 - b.x0);
      const cx = (b.x0 + b.x1) / 2;
      const leftMargin = b.x0;
      const rightMargin = safeW - b.x1;

      const sharesColumnLeftEdge = list.some((other, oIdx) => {
        if (oIdx === idx || !other?.bbox) return false;
        const ob = other.bbox;
        const horizOverlap = Math.min(b.x1, ob.x1) - Math.max(b.x0, ob.x0);
        return (
          horizOverlap > 0 &&
          Math.abs(ob.x0 - b.x0) <= 14 &&
          Math.abs(ob.y0 - b.y0) <= 180
        );
      });

      let align = 'center';
      if (sharesColumnLeftEdge || (boxW > safeW * 0.68 && leftMargin <= safeW * 0.18)) {
        align = 'left';
      } else if (Math.abs(cx - safeW / 2) <= safeW * 0.08) {
        align = 'center';
      } else if (rightMargin <= safeW * 0.10 && leftMargin >= safeW * 0.62 && boxW <= safeW * 0.30) {
        align = 'right';
      } else if (leftMargin <= safeW * 0.18) {
        align = 'left';
      }

      list[idx].align = align;
    }
  });

  return list;
}

function mergeOrientedBoxes(sorted, angle) {
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;

  sorted.forEach((r) => {
    const ob = r.orientedBox;
    const corners = ob
      ? (() => {
          const hw = ob.w / 2;
          const hh = ob.h / 2;
          const rc = Math.cos(ob.angle || 0);
          const rs = Math.sin(ob.angle || 0);
          return [
            [-hw, -hh],
            [hw, -hh],
            [hw, hh],
            [-hw, hh]
          ].map(([lx, ly]) => [ob.cx + lx * rc - ly * rs, ob.cy + lx * rs + ly * rc]);
        })()
      : [
          [r.bbox.x0, r.bbox.y0],
          [r.bbox.x1, r.bbox.y0],
          [r.bbox.x1, r.bbox.y1],
          [r.bbox.x0, r.bbox.y1]
        ];

    corners.forEach(([x, y]) => {
      const u = x * cosA + y * sinA;
      const v = -x * sinA + y * cosA;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    });
  });

  const midU = (minU + maxU) / 2;
  const midV = (minV + maxV) / 2;
  return {
    cx: midU * cosA - midV * sinA,
    cy: midU * sinA + midV * cosA,
    w: Math.max(1, maxU - minU),
    h: Math.max(1, maxV - minV),
    angle
  };
}

/**
 * Merge horizontally adjacent fragments sitting on the same visual line
 * (e.g. edge-clipped bottom ticker tails) while keeping distant columns or
 * regions separated by a divider/background boundary separate.
 *
 * @param {Array} regions
 * @param {{ canMergeSameLine?: (a: object, b: object) => boolean }} [opts]
 * @returns {Array}
 */
export function mergeSameLineRegions(regions, opts = {}) {
  const valid = (regions || []).filter((r) => r && r.bbox);
  if (valid.length <= 1) return valid.map((r) => ({ ...r }));
  const canMergeSameLine =
    typeof opts.canMergeSameLine === 'function' ? opts.canMergeSameLine : null;

  const sorted = valid
    .map((r) => ({ ...r }))
    .sort((a, b) => {
      const cyA = a.orientedBox?.cy ?? (a.bbox.y0 + a.bbox.y1) / 2;
      const cyB = b.orientedBox?.cy ?? (b.bbox.y0 + b.bbox.y1) / 2;
      return Math.abs(cyA - cyB) <= 6 ? a.bbox.x0 - b.bbox.x0 : cyA - cyB;
    });

  const used = new Set();
  const merged = [];

  for (let i = 0; i < sorted.length; i += 1) {
    if (used.has(i)) continue;
    used.add(i);
    const chain = [sorted[i]];

    let advanced = true;
    while (advanced) {
      advanced = false;
      const cur = chain[chain.length - 1];
      const angA = cur.angle || 0;
      const hA = cur.orientedBox?.h || Math.max(1, cur.bbox.y1 - cur.bbox.y0);
      const wA = cur.orientedBox?.w || Math.max(1, cur.bbox.x1 - cur.bbox.x0);
      const cxA = cur.orientedBox?.cx ?? (cur.bbox.x0 + cur.bbox.x1) / 2;
      const cyA = cur.orientedBox?.cy ?? (cur.bbox.y0 + cur.bbox.y1) / 2;

      let bestIdx = -1;
      let bestGapX = Infinity;

      for (let j = 0; j < sorted.length; j += 1) {
        if (used.has(j)) continue;
        const cand = sorted[j];
        const angB = cand.angle || 0;
        if (Math.abs(angA - angB) > 0.055) continue;

        const hB = cand.orientedBox?.h || Math.max(1, cand.bbox.y1 - cand.bbox.y0);
        if (Math.max(hA, hB) / Math.min(hA, hB) > 1.45) continue;

        const wB = cand.orientedBox?.w || Math.max(1, cand.bbox.x1 - cand.bbox.x0);
        const cxB = cand.orientedBox?.cx ?? (cand.bbox.x0 + cand.bbox.x1) / 2;
        const cyB = cand.orientedBox?.cy ?? (cand.bbox.y0 + cand.bbox.y1) / 2;

        const avgA = (angA + angB) / 2;
        let perpDiff;
        let gapX;
        if (Math.abs(avgA) >= 0.014) {
          const dx = cxB - cxA;
          const dy = cyB - cyA;
          perpDiff = Math.abs(-dx * Math.sin(avgA) + dy * Math.cos(avgA));
          const along = dx * Math.cos(avgA) + dy * Math.sin(avgA);
          gapX = along - (wA + wB) / 2;
        } else {
          perpDiff = Math.abs(cyB - cyA);
          gapX = cand.bbox.x0 - cur.bbox.x1;
        }

        const minGapX = -Math.min(Math.max(hA, hB) * 0.65, Math.min(wA, wB) * 0.35);
        if (
          perpDiff <= Math.min(hA, hB) * 0.45 &&
          gapX >= minGapX &&
          gapX <= Math.max(hA, hB) * 1.35 &&
          gapX < bestGapX &&
          (!canMergeSameLine || canMergeSameLine(cur, cand))
        ) {
          bestGapX = gapX;
          bestIdx = j;
        }
      }

      if (bestIdx !== -1) {
        used.add(bestIdx);
        chain.push(sorted[bestIdx]);
        advanced = true;
      }
    }

    if (chain.length === 1) {
      merged.push(chain[0]);
      continue;
    }

    const avgAngle = chain.reduce((s, r) => s + (r.angle || 0), 0) / chain.length;
    const finalAngle = Math.abs((avgAngle * 180) / Math.PI) >= 0.8 ? avgAngle : 0;
    const orientedBox = mergeOrientedBoxes(chain, finalAngle);
    const bbox = {
      x0: Math.min(...chain.map((r) => r.bbox.x0)),
      y0: Math.min(...chain.map((r) => r.bbox.y0)),
      x1: Math.max(...chain.map((r) => r.bbox.x1)),
      y1: Math.max(...chain.map((r) => r.bbox.y1))
    };
    const eraseRects = chain.flatMap((r) =>
      Array.isArray(r.eraseRects) && r.eraseRects.length > 0
        ? r.eraseRects
        : [{ ...r.bbox, orientedBox: r.orientedBox }]
    );
    merged.push({
      ...chain[0],
      text: chain
        .map((r) => String(r.text || '').trim())
        .filter(Boolean)
        .join(' '),
      confidence:
        chain.reduce((s, r) => s + (typeof r.confidence === 'number' ? r.confidence : 80), 0) /
        chain.length,
      medianWordHeight: medianNumber(
        chain.map((r) => r.medianWordHeight || Math.max(1, r.bbox.y1 - r.bbox.y0))
      ),
      angle: finalAngle,
      orientedBox,
      bbox,
      eraseRects
    });
  }

  return merged;
}

/**
 * Merge stacked multi-line regions sharing a groupId into cohesive paragraph regions
 * for whole-sentence translation while preserving individual eraseRects.
 *
 * @param {Array} regions
 * @param {number} imgW
 * @param {{ canMerge?: (a: object, b: object) => boolean, canMergeSameLine?: (a: object, b: object) => boolean }} [opts]
 * @returns {Array}
 */
export function mergeParagraphRegions(regions, imgW, opts = {}) {
  const list = mergeSameLineRegions(regions, { canMergeSameLine: opts.canMergeSameLine });
  if (list.length === 0) return [];
  inferRegionAlignments(list, imgW, opts);

  const grouped = new Map();
  const output = [];

  list.forEach((region) => {
    if (region.groupId === undefined) {
      output.push({
        ...region,
        text: postProcessOcrText(region.text),
        lineCount: 1,
        angle: region.angle || 0
      });
      return;
    }
    if (!grouped.has(region.groupId)) grouped.set(region.groupId, []);
    grouped.get(region.groupId).push(region);
  });

  grouped.forEach((group) => {
    const sorted = group.slice().sort((a, b) => a.bbox.y0 - b.bbox.y0);
    if (sorted.length < 2) {
      const single = sorted[0];
      output.push({
        ...single,
        text: postProcessOcrText(single.text),
        lineCount: 1,
        angle: single.angle || 0
      });
      return;
    }

    const mergedText = postProcessOcrText(sorted.map((r) => r.text).join(' '));
    const bbox = {
      x0: Math.min(...sorted.map((r) => r.bbox.x0)),
      y0: Math.min(...sorted.map((r) => r.bbox.y0)),
      x1: Math.max(...sorted.map((r) => r.bbox.x1)),
      y1: Math.max(...sorted.map((r) => r.bbox.y1))
    };
    const eraseRects = sorted.flatMap((r) =>
      Array.isArray(r.eraseRects) && r.eraseRects.length > 0
        ? r.eraseRects
        : [{ ...r.bbox, orientedBox: r.orientedBox }]
    );
    const medWordH = medianNumber(
      sorted.map((r) => r.medianWordHeight || Math.max(1, r.bbox.y1 - r.bbox.y0))
    );
    const avgConf =
      sorted.reduce((sum, r) => sum + (typeof r.confidence === 'number' ? r.confidence : 80), 0) /
      sorted.length;
    const angles = sorted.map((r) => r.angle || 0);
    const avgAngle = angles.reduce((sum, a) => sum + a, 0) / angles.length;
    const finalAngle = Math.abs((avgAngle * 180) / Math.PI) >= 0.8 ? avgAngle : 0;
    const orientedBox = mergeOrientedBoxes(sorted, finalAngle);

    output.push({
      text: mergedText,
      confidence: avgConf,
      medianWordHeight: medWordH,
      bbox,
      orientedBox,
      eraseRects,
      lineCount: sorted.length,
      align: sorted[0].align || 'left',
      angle: finalAngle
    });
  });

  return output.sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);
}

