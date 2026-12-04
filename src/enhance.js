/**
 * Output modes for a flattened page.
 *
 * The interesting one is `scan`, which divides the page by its own paper level
 * (normaliseBackground) and then binarises using Sauvola's method.
 * A photographed page is never evenly lit, so a single global cutoff is always
 * wrong somewhere. Sauvola compares each pixel to the mean and standard
 * deviation of its neighbourhood, so flat paper stays white however bright it
 * happens to be locally, while ink stays black.
 */

const clone = (image) => ({
  width: image.width,
  height: image.height,
  data: new Uint8ClampedArray(image.data),
});

/** Rec. 601 luma, which matches how the eye weights the channels. */
export function toGreyscale(image) {
  const out = clone(image);
  const d = out.data;
  for (let i = 0; i < d.length; i += 4) {
    const y = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    d[i] = y; d[i + 1] = y; d[i + 2] = y; d[i + 3] = 255;
  }
  return out;
}

/**
 * Summed-area tables of the grey values and their squares.
 *
 * These make the mean and variance of any rectangle a constant-time lookup, so
 * the window size costs nothing — without them a 31-pixel window would be
 * roughly a thousand reads per pixel.
 */
function integralImages(grey, width, height) {
  const w1 = width + 1;
  const sum = new Float64Array(w1 * (height + 1));
  const sumSq = new Float64Array(w1 * (height + 1));
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    let rowSumSq = 0;
    for (let x = 0; x < width; x++) {
      const v = grey[y * width + x];
      rowSum += v;
      rowSumSq += v * v;
      sum[(y + 1) * w1 + (x + 1)] = sum[y * w1 + (x + 1)] + rowSum;
      sumSq[(y + 1) * w1 + (x + 1)] = sumSq[y * w1 + (x + 1)] + rowSumSq;
    }
  }
  return { sum, sumSq, w1 };
}

const rectSum = (table, w1, x0, y0, x1, y1) =>
  table[y1 * w1 + x1] - table[y0 * w1 + x1] - table[y1 * w1 + x0] + table[y0 * w1 + x0];

/**
 * Sauvola binarisation.
 *
 * T = m * (1 + k * (s / R - 1)) where m and s are the local mean and standard
 * deviation and R = 128 is the dynamic range of an 8-bit image. Where the
 * neighbourhood is flat (s near 0) the threshold falls well below the mean, so
 * blank paper does not get speckled by its own noise.
 */
export function adaptiveThreshold(image, options = {}) {
  const { width, height } = image;
  const windowSize = options.windowSize ?? defaultWindow(width, height);
  const k = options.k ?? 0.2;
  const R = 128;
  const radius = Math.max(1, (windowSize - 1) >> 1);

  const grey = new Float64Array(width * height);
  for (let i = 0, p = 0; i < image.data.length; i += 4, p++) {
    grey[p] = 0.299 * image.data[i] + 0.587 * image.data[i + 1] + 0.114 * image.data[i + 2];
  }

  const { sum, sumSq, w1 } = integralImages(grey, width, height);
  const out = {
    width,
    height,
    data: new Uint8ClampedArray(width * height * 4),
  };

  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height, y + radius + 1);
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width, x + radius + 1);
      const area = (x1 - x0) * (y1 - y0);

      const s1 = rectSum(sum, w1, x0, y0, x1, y1);
      const s2 = rectSum(sumSq, w1, x0, y0, x1, y1);
      const mean = s1 / area;
      const variance = Math.max(0, s2 / area - mean * mean);
      const stdDev = Math.sqrt(variance);

      const threshold = mean * (1 + k * (stdDev / R - 1));
      const value = grey[y * width + x] <= threshold ? 0 : 255;

      const o = (y * width + x) * 4;
      out.data[o] = value; out.data[o + 1] = value; out.data[o + 2] = value; out.data[o + 3] = 255;
    }
  }
  return out;
}

/**
 * A window roughly a twentieth of the short edge: comfortably wider than a
 * stroke, comfortably narrower than the lighting gradient across the page.
 */
function defaultWindow(width, height) {
  const shortEdge = Math.min(width, height);
  const w = Math.round(shortEdge / 20);
  return Math.max(15, w % 2 === 0 ? w + 1 : w);
}

/**
 * Colour mode: keep the colours, but drag the paper back to white.
 *
 * Each channel is scaled so its 95th percentile lands on white. The percentile
 * rather than the maximum, because one specular highlight would otherwise set
 * the scale for the whole image and nothing else would move.
 */
export function colourBoost(image) {
  const out = clone(image);
  const d = out.data;
  for (let c = 0; c < 3; c++) {
    const hist = new Uint32Array(256);
    for (let i = c; i < d.length; i += 4) hist[d[i]]++;
    const total = d.length / 4;
    let seen = 0;
    let p95 = 255;
    for (let v = 0; v < 256; v++) {
      seen += hist[v];
      if (seen >= total * 0.95) { p95 = v; break; }
    }
    const scale = 255 / Math.max(1, p95);
    for (let i = c; i < d.length; i += 4) d[i] = d[i] * scale;
  }
  return out;
}

/**
 * Estimate the background over a window a quarter of the short edge across.
 * Ink covers only a few percent of a page, so a window that large is dominated
 * by paper and tracks the lighting rather than the writing.
 */
function defaultBackgroundRadius(width, height) {
  return Math.max(8, Math.round(Math.min(width, height) / 8));
}

/** Box mean of a single channel, via a summed-area table. */
export function boxMean(channel, width, height, radius) {
  const w1 = width + 1;
  const sum = new Float64Array(w1 * (height + 1));
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    for (let x = 0; x < width; x++) {
      rowSum += channel[y * width + x];
      sum[(y + 1) * w1 + (x + 1)] = sum[y * w1 + (x + 1)] + rowSum;
    }
  }
  const out = new Float64Array(width * height);
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height, y + radius + 1);
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width, x + radius + 1);
      out[y * width + x] = rectSum(sum, w1, x0, y0, x1, y1) / ((x1 - x0) * (y1 - y0));
    }
  }
  return out;
}

/**
 * Flat-field correction: divide the page by its own local background.
 *
 * A photographed page is lit unevenly — a lamp on one side leaves the far
 * corner dim, and the phone itself casts a shadow. A single global scale, which
 * is all colourBoost can apply, moves the whole image together and so cannot
 * flatten a gradient; it lifts the bright end to white and leaves the dim end
 * grey. Dividing each pixel by the paper level measured around it removes the
 * gradient instead of sliding it.
 *
 * The gain is capped because the background estimate is only trustworthy where
 * paper dominates the window. Over a large dark region — a photograph, a solid
 * block of fill — the estimate collapses towards the ink, and an uncapped
 * division would divide that region back up to white and erase it. A cap of two
 * is enough to rescue paper sitting at half brightness while bounding the damage
 * anywhere the assumption fails.
 */
export function flattenIllumination(image, options = {}) {
  const { width, height } = image;
  const radius = options.radius ?? defaultBackgroundRadius(width, height);
  const maxGain = options.maxGain ?? 2;

  const out = clone(image);
  const n = width * height;
  const channel = new Float64Array(n);

  for (let c = 0; c < 3; c++) {
    for (let p = 0, i = c; p < n; p++, i += 4) channel[p] = image.data[i];
    const background = boxMean(channel, width, height, radius);
    for (let p = 0, i = c; p < n; p++, i += 4) {
      out.data[i] = channel[p] * Math.min(maxGain, 255 / Math.max(1, background[p]));
    }
  }
  return out;
}

/**
 * Running max or min over a window of 2*radius+1 along one axis, from `src`
 * into `dst`. A monotonic deque keeps it O(n) per line whatever the radius, so
 * the window can grow with the page without the cost growing too.
 */
function slidingExtreme(src, dst, width, height, radius, horizontal, takeMax) {
  const lines = horizontal ? height : width;
  const len = horizontal ? width : height;
  const stride = horizontal ? 1 : width;
  const deque = new Int32Array(len);
  for (let line = 0; line < lines; line++) {
    const base = horizontal ? line * width : line;
    let head = 0;
    let tail = 0;
    let next = 0;
    for (let i = 0; i < len; i++) {
      const last = Math.min(len - 1, i + radius);
      for (; next <= last; next++) {
        const v = src[base + next * stride];
        if (takeMax) {
          while (tail > head && src[base + deque[tail - 1] * stride] <= v) tail--;
        } else {
          while (tail > head && src[base + deque[tail - 1] * stride] >= v) tail--;
        }
        deque[tail++] = next;
      }
      while (deque[head] < i - radius) head++;
      dst[base + i * stride] = src[base + deque[head] * stride];
    }
  }
}

/**
 * Morphological closing along the given axes: a max filter, then a min filter
 * of the same size. It fills in anything darker than its surroundings and
 * narrower than the window, and leaves everything wider exactly where it was —
 * including the edge of a wide shadow, which a max filter alone would push
 * outwards by the window's width.
 */
export function closing(grey, width, height, radius, { horizontal = true, vertical = true } = {}) {
  let a = grey;
  let b = new Uint8Array(grey.length);
  const pass = (h, takeMax) => {
    slidingExtreme(a, b, width, height, radius, h, takeMax);
    const t = a === grey ? new Uint8Array(grey.length) : a;
    a = b;
    b = t;
  };
  for (const takeMax of [true, false]) {
    if (horizontal) pass(true, takeMax);
    if (vertical) pass(false, takeMax);
  }
  return a;
}

/**
 * Scales for the Scan background estimate, from the short edge of the page.
 *
 * `stroke` (about 1/200) must be wider than a pen or pencil stroke and
 * narrower than a fold's shadow. `reach` (about 1/12) must be longer than a
 * letter or a word fragment and shorter than a fold or a shadow edge, which
 * run most of the way across the page.
 */
function paperScales(width, height) {
  const shortEdge = Math.min(width, height);
  return {
    stroke: Math.max(2, Math.round(shortEdge / 200)),
    reach: Math.max(8, Math.round(shortEdge / 12)),
  };
}

/** How far the blurred paper level may rise above the unblurred one. */
const EDGE_SLACK = 8;

/**
 * Divide a page by its own paper level, so that Scan sees white paper
 * everywhere — in a fold, in a hand shadow, under a lamp.
 *
 * Sauvola alone cannot do this. It compares each pixel to its neighbourhood,
 * so a shadow narrower than its window — a crease is the common case — reads
 * as a dark mark on light paper, exactly like ink, and turns into a black
 * stripe. See docs/findings (2026-09-09, "a crease turns into a black stripe").
 *
 * The paper level has to follow every shadow and no ink. Width alone cannot
 * tell them apart on a real page: a crease is only a few strokes wide and can
 * be darker than pencil. What does differ is shape. Shadows and creases are
 * long — they cross most of the page — and wide enough not to be a ruled line.
 * Ink is compact (letters, words) or thin (ruled lines, fraction bars). So the
 * paper level is the larger of two estimates:
 *
 *  - a closing of the stroke scale in both directions, which fills in thin
 *    things and keeps anything wider than a stroke, and
 *  - the darker of a horizontal and a vertical closing of the reach scale,
 *    which fills in anything short in both directions and keeps anything long
 *    in either one.
 *
 * A pixel stays in the paper level only if it is both wide and long, which is
 * what a shadow is and what writing is not. A box blur of the stroke scale
 * smooths the result, kept from rising far above the unblurred level so hard
 * edges stay hard.
 *
 * Dividing by it lifts paper to white while ink, which the estimate never saw,
 * keeps its contrast. The gain is capped for flattenIllumination's reason: in a
 * large dark region the estimate is the region itself, and an uncapped
 * division would wash it out.
 *
 * Returns a grey image, every channel equal. The caller binarises it.
 */
export function normaliseBackground(image, options = {}) {
  const { width, height } = image;
  const scales = paperScales(width, height);
  const stroke = options.stroke ?? scales.stroke;
  const reach = options.reach ?? scales.reach;
  const blur = options.blur ?? stroke;
  const maxGain = options.maxGain ?? 2.5;
  const n = width * height;

  const grey = new Uint8Array(n);
  for (let i = 0, p = 0; p < n; i += 4, p++) {
    grey[p] = 0.299 * image.data[i] + 0.587 * image.data[i + 1] + 0.114 * image.data[i + 2] + 0.5;
  }

  const wide = closing(grey, width, height, stroke);
  const acrossRows = closing(grey, width, height, reach, { vertical: false });
  const acrossCols = closing(grey, width, height, reach, { horizontal: false });
  const level = new Float64Array(n);
  for (let p = 0; p < n; p++) level[p] = Math.max(wide[p], Math.min(acrossRows[p], acrossCols[p]));
  // The blur smooths noise but would also smear a hard shadow edge, leaving
  // the first few pixels on the dark side divided by a level too bright for
  // them — a thin dark fringe Sauvola then picks out as a line. Not letting
  // the blurred level rise more than a few grey levels above the unblurred
  // one removes the fringe and leaves the smoothing alone everywhere else.
  const background = blur > 0 ? boxMean(level, width, height, blur) : level;
  if (blur > 0) for (let p = 0; p < n; p++) background[p] = Math.min(background[p], level[p] + EDGE_SLACK);

  const out = { width, height, data: new Uint8ClampedArray(n * 4) };
  for (let p = 0, o = 0; p < n; p++, o += 4) {
    const v = grey[p] * Math.min(maxGain, 255 / Math.max(1, background[p]));
    out.data[o] = v; out.data[o + 1] = v; out.data[o + 2] = v; out.data[o + 3] = 255;
  }
  return out;
}

export function applyMode(image, mode) {
  switch (mode) {
    case 'original': return clone(image);
    case 'grey': return toGreyscale(image);
    // Normalise first: Sauvola is local, but only as local as its window, and
    // a crease or a hard shadow edge is narrower than that and would turn
    // black. flattenIllumination is no help here — its background is far too
    // coarse to follow a fold — so Scan has its own, stroke-scale estimate.
    case 'scan': return adaptiveThreshold(normaliseBackground(image));
    // Flatten first: colourBoost slides the whole image at once, so it needs a
    // page that is already evenly lit.
    case 'colour': return colourBoost(flattenIllumination(image));
    default: throw new Error(`unknown mode: ${mode}`);
  }
}
