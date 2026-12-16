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

  const startFont = Math.max(minFont, Math.floor(Math.min(maxFont, boxH * 0.85)));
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

/**
 * Split a line's words into horizontal sub-groups when adjacent words have a wide gap
 * (e.g. two columns on the same horizontal row).
 *
 * @param {Array<{ text: string, bbox: { x0: number, y0: number, x1: number, y1: number }, confidence?: number }>} words
 * @param {number} lineHeight
 * @returns {Array<{ text: string, bbox: { x0: number, y0: number, x1: number, y1: number }, words: Array }>}
 */
export function splitLineByGaps(words, lineHeight) {
  const valid = (words || [])
    .filter((w) => w && w.bbox && String(w.text || '').trim().length > 0)
    .slice()
    .sort((a, b) => a.bbox.x0 - b.bbox.x0);

  if (valid.length === 0) return [];

  const gapThreshold = Math.max((lineHeight || 16) * 1.5, 20);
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
    words: group
  }));
}

