/**
 * Finding the page in a photograph.
 *
 * This is deliberately not general-purpose quadrilateral detection. The app
 * only ever sees one kind of scene: a bright sheet of paper, roughly filling
 * the frame, against a darker desk. Leaning on that lets the whole thing be a
 * histogram, a flood fill and a convex hull — no edge detector, no contour
 * tracing, no dependency.
 *
 * The result is a suggestion, never a decision. Every check below can return
 * null, and null means the caller opens the manual editor on its default quad
 * exactly as it did before this file existed. Detection is allowed to be
 * unsure; it is not allowed to be confidently wrong.
 *
 * The pipeline, per attempt:
 *  1. grey, optionally divided by its own large-scale lighting (see below);
 *  2. one Otsu cut, and a morphological closing of the bright mask so a fold
 *     or a pencil line across the page does not split it in two;
 *  3. the largest bright region, its convex hull, and the largest-area quad
 *     whose corners lie on that hull;
 *  4. each side re-fitted to the region's own boundary, so a corner cut off by
 *     the frame lands where its two sides meet rather than on the frame edge;
 *  5. the honesty check: every side must actually lie on a bright-inside,
 *     dark-outside edge in the image. A quad that merely encloses a bright
 *     region — a lit triangle of a half-shadowed page, a page fused with a
 *     white patch of tablecloth — fails here and the attempt returns null.
 *
 * Two attempts are made: the plain grey image, then the same image divided by
 * its own large-scale lighting, which lifts a page half in shadow back above
 * the desk. The first attempt whose quad passes the edge check wins.
 *
 * Known limitation (fix 2 territory): a page whose own edge is in deep shadow,
 * or that sits on a background as bright and busy as itself, is not found —
 * it is reported as not found, which is the point.
 */

import { boxMean, closing } from './enhance.js';

/** How much of the frame the page must cover to be believable. */
const MIN_AREA = 0.25;
/** Above this it is not a page on a desk, it is a desk. */
const MAX_AREA = 0.95;
/**
 * The paper and the desk must differ in brightness by at least this much.
 * Only a cheap pre-filter now: the edge check below is what actually rejects a
 * low-contrast guess, so this can sit low enough to let a white desk through.
 */
const MIN_SEPARATION = 12;
/** The detected region must fill this much of the quad drawn around it. */
const MIN_FILL = 0.75;
/** Closing radius for the bright mask, as a fraction of the short edge. */
const CLOSE_RADIUS = 0.01;
/** How far either side of a quad edge to sample, as a fraction of the short edge. */
const EDGE_OFFSET = 0.01;
/** The second, further outside probe, as a multiple of EDGE_OFFSET. */
const FAR_PROBE = 4;
/** An edge sample counts when inside beats outside by this share of the paper/desk separation. */
const EDGE_STEP = 0.4;
/** Every side needs at least this share of its samples to be on an edge. */
const MIN_SUPPORT = 0.6;
/** Boundary points within this distance of a side are used to re-fit it. */
const REFIT_BAND = 0.03;
/** Box radius of the lighting estimate, as a fraction of the short edge. */
const LIGHTING_RADIUS = 0.125;
/** Width of the frame's outer band checked for paper, as a fraction of the short edge. */
const BORDER_BAND = 0.03;
/** A full-frame answer needs at least this share of that band on the bright side. */
const MIN_BORDER_PAPER = 0.8;

const luma = (data, i) => (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000;

/**
 * Otsu's method: the threshold that best splits the histogram into two groups,
 * by maximising the variance between them. Exported because it is worth testing
 * on its own — it is the one piece here with a closed-form right answer.
 */
export function otsuThreshold(grey) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < grey.length; i++) hist[grey[i]]++;

  const total = grey.length;
  let sum = 0;
  for (let v = 0; v < 256; v++) sum += v * hist[v];

  let sumBackground = 0;
  let countBackground = 0;
  let best = 0;
  let bestVariance = -1;

  for (let t = 0; t < 256; t++) {
    countBackground += hist[t];
    if (countBackground === 0) continue;
    const countForeground = total - countBackground;
    if (countForeground === 0) break;

    sumBackground += t * hist[t];
    const meanBackground = sumBackground / countBackground;
    const meanForeground = (sum - sumBackground) / countForeground;
    const delta = meanBackground - meanForeground;
    const variance = countBackground * countForeground * delta * delta;

    if (variance > bestVariance) {
      bestVariance = variance;
      best = t;
    }
  }
  return best;
}

/**
 * The largest 4-connected run of set pixels in the mask.
 *
 * Iterative rather than recursive: a full-frame page on a 12MP photo would be
 * millions of pixels deep and blow the call stack.
 */
function largestComponent(mask, width, height) {
  const seen = new Uint8Array(mask.length);
  const stack = new Int32Array(mask.length);
  let bestPixels = null;
  let bestSize = 0;

  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || seen[start]) continue;

    let top = 0;
    stack[top++] = start;
    seen[start] = 1;
    const pixels = [];

    while (top > 0) {
      const p = stack[--top];
      pixels.push(p);
      const x = p % width;
      const y = (p - x) / width;
      if (x > 0 && mask[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; stack[top++] = p - 1; }
      if (x + 1 < width && mask[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; stack[top++] = p + 1; }
      if (y > 0 && mask[p - width] && !seen[p - width]) { seen[p - width] = 1; stack[top++] = p - width; }
      if (y + 1 < height && mask[p + width] && !seen[p + width]) { seen[p + width] = 1; stack[top++] = p + width; }
    }

    if (pixels.length > bestSize) {
      bestSize = pixels.length;
      bestPixels = pixels;
    }
  }
  return bestPixels;
}

/** Shoelace area of a quad, unsigned. */
function quadArea(quad) {
  let sum = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) / 2;
}

/** A quad is usable only if it turns the same way at all four corners. */
function isConvex(quad) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const o = quad[i];
    const a = quad[(i + 1) % 4];
    const b = quad[(i + 2) % 4];
    const cross = (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    if (cross === 0) return false;
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

/**
 * Convex hull of a point set (Andrew's monotone chain), counter-clockwise in
 * maths orientation, collinear points dropped.
 */
export function convexHull(points) {
  const pts = points.slice().sort((a, b) => a.x - b.x || a.y - b.y);
  if (pts.length < 3) return pts;
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

const triangleArea = (a, b, c) => Math.abs(cross(a, b, c)) / 2;

/**
 * The largest-area quadrilateral whose corners are vertices of a convex
 * polygon, in the polygon's own order.
 *
 * For each diagonal (i, k) the best third and fourth corners are independent —
 * one on each side — so it is two linear scans per diagonal. A pixel region's
 * hull has at most a couple of hundred vertices at detection size, so the
 * cubic cost stays in the low millions of operations.
 */
export function largestQuad(hull) {
  const n = hull.length;
  if (n < 4) return null;
  let best = -1;
  let quad = null;
  for (let i = 0; i < n; i++) {
    for (let k = i + 2; k < n; k++) {
      if (i === 0 && k === n - 1) continue;
      let bj = -1;
      let areaJ = -1;
      for (let j = i + 1; j < k; j++) {
        const a = triangleArea(hull[i], hull[j], hull[k]);
        if (a > areaJ) { areaJ = a; bj = j; }
      }
      let bl = -1;
      let areaL = -1;
      for (let l = k + 1; l < n + i; l++) {
        const a = triangleArea(hull[k], hull[l % n], hull[i]);
        if (a > areaL) { areaL = a; bl = l % n; }
      }
      if (areaJ + areaL > best) {
        best = areaJ + areaL;
        quad = [hull[i], hull[bj], hull[k], hull[bl]];
      }
    }
  }
  return quad;
}

/**
 * Put four corners of a convex quad into [TL, TR, BR, BL]: clockwise on
 * screen, starting from the corner nearest the frame's top-left (smallest
 * x + y) — the same order the corner editor and solveHomography use.
 */
function orderCorners(q) {
  let s = 0;
  for (let i = 0; i < 4; i++) s += q[i].x * q[(i + 1) % 4].y - q[(i + 1) % 4].x * q[i].y;
  const cw = s < 0 ? [q[0], q[3], q[2], q[1]] : q;
  let start = 0;
  for (let i = 1; i < 4; i++) if (cw[i].x + cw[i].y < cw[start].x + cw[start].y) start = i;
  return [0, 1, 2, 3].map((i) => cw[(start + i) % 4]);
}

/** Total-least-squares line through points, as a point and a unit direction. */
function fitLine(pts) {
  let mx = 0;
  let my = 0;
  for (const p of pts) { mx += p.x; my += p.y; }
  mx /= pts.length;
  my /= pts.length;
  let sxx = 0, syy = 0, sxy = 0;
  for (const p of pts) {
    const dx = p.x - mx;
    const dy = p.y - my;
    sxx += dx * dx; syy += dy * dy; sxy += dx * dy;
  }
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  return { px: mx, py: my, dx: Math.cos(theta), dy: Math.sin(theta) };
}

function intersectLines(l1, l2) {
  const det = l1.dx * l2.dy - l1.dy * l2.dx;
  if (Math.abs(det) < 1e-9) return null;
  const t = ((l2.px - l1.px) * l2.dy - (l2.py - l1.py) * l2.dx) / det;
  return { x: l1.px + l1.dx * t, y: l1.py + l1.dy * t };
}

/**
 * Re-fit each side of the quad to the region's boundary pixels near it, and
 * re-intersect neighbouring sides for the corners.
 *
 * The hull's corners are pixel extremes, so they wobble with noise; a line
 * through a whole side does not. More usefully, when a corner of the page is
 * outside the frame the hull has a flat stretch along the frame edge, and the
 * largest quad has to put a corner somewhere on it. Re-fitting the two real
 * sides and meeting them puts the corner where the page actually goes. Points
 * on the frame edge are never used: they are the frame, not the page.
 */
function refitQuad(quad, boundary, width, height, band) {
  const lines = quad.map((a, i) => {
    const b = quad[(i + 1) % 4];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const ux = (b.x - a.x) / len;
    const uy = (b.y - a.y) / len;
    const near = [];
    for (const p of boundary) {
      if (p.x < 1 || p.y < 1 || p.x > width - 1 || p.y > height - 1) continue;
      const along = (p.x - a.x) * ux + (p.y - a.y) * uy;
      if (along < len * 0.1 || along > len * 0.9) continue;
      if (Math.abs((p.x - a.x) * uy - (p.y - a.y) * ux) <= band) near.push(p);
    }
    return near.length >= 8 ? fitLine(near) : { px: a.x, py: a.y, dx: ux, dy: uy };
  });
  const out = [];
  for (let i = 0; i < 4; i++) {
    const corner = intersectLines(lines[(i + 3) % 4], lines[i]);
    if (!corner || !Number.isFinite(corner.x) || !Number.isFinite(corner.y)) return quad;
    out.push(corner);
  }
  return out;
}

/**
 * How much of each side of `quad` lies on a real page edge.
 *
 * Along the middle 80% of each side, compare the (lightly smoothed) image a
 * short step inside the quad with the same step outside, and with a point
 * FAR_PROBE steps outside. A sample is support when inside is brighter than
 * both by at least `step` — the second probe is what tells a page edge from a
 * dark crease across the paper, which is dark just outside and white beyond. Samples whose probes fall off
 * the frame are skipped rather than counted against the side, so a page that
 * runs to the frame edge is not punished for it; a side with too few in-frame
 * samples to judge gets no support at all.
 *
 * Exported for testing. Returns one fraction per side, in the quad's order.
 */
export function edgeSupport(level, width, height, quad, offset, step) {
  const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) / 4;
  const cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) / 4;
  const at = (x, y) => level[Math.round(y) * width + Math.round(x)];
  const inFrame = (x, y) => x >= 0 && y >= 0 && x <= width - 1 && y <= height - 1;
  return quad.map((a, i) => {
    const b = quad[(i + 1) % 4];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (!(len > 0)) return 0;
    let nx = -(b.y - a.y) / len;
    let ny = (b.x - a.x) / len;
    if (nx * (cx - (a.x + b.x) / 2) + ny * (cy - (a.y + b.y) / 2) < 0) { nx = -nx; ny = -ny; }
    const samples = Math.max(8, Math.round(len / 2));
    let onEdge = 0;
    let judged = 0;
    for (let s = 0; s <= samples; s++) {
      const t = 0.1 + (0.8 * s) / samples;
      const px = a.x + (b.x - a.x) * t;
      const py = a.y + (b.y - a.y) * t;
      const ix = px + nx * offset, iy = py + ny * offset;
      const ox = px - nx * offset, oy = py - ny * offset;
      if (!inFrame(ix, iy) || !inFrame(ox, oy)) continue;
      judged++;
      const inside = at(ix, iy);
      if (inside - at(ox, oy) < step) continue;
      // Further out it must still be darker: a crease or a pencil line across
      // the page is dark just outside the side and paper again beyond it.
      const fx = px - nx * offset * FAR_PROBE, fy = py - ny * offset * FAR_PROBE;
      if (inFrame(fx, fy) && inside - at(fx, fy) < step) continue;
      onEdge++;
    }
    return judged >= 4 ? onEdge / judged : 0;
  });
}

/**
 * Divide a grey image by its own large-scale lighting, rescaled to the image's
 * mean so the result stays in range. A shadow falls on desk and paper alike,
 * so dividing it out restores the paper/desk contrast inside the shadow.
 * The gain is clamped to [0.5, 2]: far from the page the box sees only desk,
 * and an unclamped division would lift the desk to the paper's level.
 */
function divideOutLighting(grey, width, height) {
  const radius = Math.max(4, Math.round(Math.min(width, height) * LIGHTING_RADIUS));
  const light = boxMean(grey, width, height, radius);
  let mean = 0;
  for (let p = 0; p < grey.length; p++) mean += grey[p];
  mean /= grey.length;
  const out = new Uint8Array(grey.length);
  for (let p = 0; p < grey.length; p++) {
    out[p] = Math.min(255, grey[p] * Math.min(2, Math.max(0.5, mean / Math.max(1, light[p]))));
  }
  return out;
}

/**
 * One detection attempt on one grey image. Returns { quad } or { quad: null, reason }.
 * checkBorder: only call the page full-frame if the frame's border is paper.
 */
function attempt(grey, width, height, checkBorder) {
  const n = width * height;
  const shortEdge = Math.min(width, height);
  const threshold = otsuThreshold(grey);

  // Reject on contrast before doing any work: if the two sides of the split
  // have nearly the same mean there is no paper-against-desk edge to find.
  let sumBright = 0, countBright = 0, sumDark = 0, countDark = 0;
  for (let p = 0; p < n; p++) {
    if (grey[p] > threshold) { sumBright += grey[p]; countBright++; }
    else { sumDark += grey[p]; countDark++; }
  }
  if (countBright === 0 || countDark === 0) return { quad: null, reason: 'one brightness class' };
  const separation = sumBright / countBright - sumDark / countDark;
  if (separation < MIN_SEPARATION) {
    return { quad: null, reason: `separation ${separation.toFixed(0)} < ${MIN_SEPARATION}` };
  }

  // Closing the mask fills dark gaps narrower than the window — a crease's
  // shadow, a pencil line — so they cannot cut the page into pieces.
  let mask = new Uint8Array(n);
  for (let p = 0; p < n; p++) mask[p] = grey[p] > threshold ? 255 : 0;
  mask = closing(mask, width, height, Math.max(1, Math.round(shortEdge * CLOSE_RADIUS)));

  const page = largestComponent(mask, width, height);
  if (!page) return { quad: null, reason: 'no bright region' };
  const share = page.length / n;
  if (share < MIN_AREA) return { quad: null, reason: `region ${(share * 100).toFixed(0)}% < ${MIN_AREA * 100}% of frame` };
  // A region past the cap is a page shot edge to edge: the frame is its
  // outline. There is print on it (the contrast check above passed), so this
  // is not a blank white wall. Returning null here would send the user to the
  // inset default quad, which crops off the text at the margins.
  if (share > MAX_AREA) {
    const reason = `region ${(share * 100).toFixed(0)}% > ${MAX_AREA * 100}% of frame`;
    // Unless the frame's own border is not paper. A page held over a busy
    // poster gets there too once the lighting is divided out: the poster is
    // lifted into the bright class and closing knits it to the page. Before
    // closing, a real full-frame page is bright almost all the way round the
    // border (only print touches it); a busy background is half dark.
    if (checkBorder) {
      const band = Math.max(1, Math.round(shortEdge * BORDER_BAND));
      let inBand = 0, paper = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          if (x >= band && x < width - band && y >= band && y < height - band) continue;
          inBand++;
          if (grey[y * width + x] > threshold) paper++;
        }
      }
      if (paper / inBand < MIN_BORDER_PAPER) {
        return { quad: null, reason: `${reason}, but border only ${(paper / inBand).toFixed(2)} paper < ${MIN_BORDER_PAPER}` };
      }
    }
    return {
      quad: [{ x: 0, y: 0 }, { x: width - 1, y: 0 }, { x: width - 1, y: height - 1 }, { x: 0, y: height - 1 }],
      reason: `${reason}: page fills the frame`,
    };
  }

  // The two ends of each row are all the hull needs; the boundary (any region
  // pixel with a neighbour outside it) is what the sides get re-fitted to.
  const inPage = new Uint8Array(n);
  for (const p of page) inPage[p] = 1;
  const rowMin = new Int32Array(height).fill(width);
  const rowMax = new Int32Array(height).fill(-1);
  const boundary = [];
  for (const p of page) {
    const x = p % width;
    const y = (p - x) / width;
    if (x < rowMin[y]) rowMin[y] = x;
    if (x > rowMax[y]) rowMax[y] = x;
    if (x === 0 || y === 0 || x === width - 1 || y === height - 1
      || !inPage[p - 1] || !inPage[p + 1] || !inPage[p - width] || !inPage[p + width]) {
      boundary.push({ x: x + 0.5, y: y + 0.5 });
    }
  }
  const ends = [];
  for (let y = 0; y < height; y++) {
    if (rowMax[y] < 0) continue;
    ends.push({ x: rowMin[y], y }, { x: rowMax[y] + 1, y }, { x: rowMin[y], y: y + 1 }, { x: rowMax[y] + 1, y: y + 1 });
  }
  const hullQuad = largestQuad(convexHull(ends));
  if (!hullQuad) return { quad: null, reason: 'region has no area' };

  let quad = orderCorners(hullQuad);
  if (!isConvex(quad)) return { quad: null, reason: 'quad is not convex' };
  // The region has to actually fill the quad drawn around it. A speckled mask
  // or an L-shaped shadow produce a large quad with far too little inside.
  const fill = page.length / quadArea(quad);
  if (!(fill >= MIN_FILL)) return { quad: null, reason: `fill ${fill.toFixed(2)} < ${MIN_FILL}` };

  quad = orderCorners(refitQuad(quad, boundary, width, height, Math.max(3, shortEdge * REFIT_BAND)));
  if (!isConvex(quad)) return { quad: null, reason: 'refitted quad is not convex' };

  // The honesty check. Filling its quad says the region is quad-shaped; it
  // does not say the quad is the page. Only an edge under every side does.
  const level = boxMean(grey, width, height, 1);
  const support = edgeSupport(level, width, height, quad,
    Math.max(2, Math.round(shortEdge * EDGE_OFFSET)), separation * EDGE_STEP);
  if (Math.min(...support) < MIN_SUPPORT) {
    return {
      quad: null,
      reason: `edge support ${support.map((v) => v.toFixed(2)).join('/')} (a side below ${MIN_SUPPORT})`,
    };
  }

  // A corner past the frame edge (the page ran out of shot) is pulled back
  // onto it: the editor and the warp both work in the photo's own bounds.
  const clamp = (v, hi) => Math.max(0, Math.min(hi, v));
  return { quad: quad.map((p) => ({ x: clamp(p.x, width - 1), y: clamp(p.y, height - 1) })), support };
}

/**
 * Detect the page and say why: { quad, attempts: [{ lighting, reason?, support? }] }.
 * quad is null when no attempt passed. The reasons exist for the comparison
 * harness and for debugging; the app only wants detectPageQuad.
 */
export function explainPageQuad(image) {
  const { width, height, data } = image;
  if (width < 16 || height < 16) return { quad: null, attempts: [{ lighting: 'plain', reason: 'image too small' }] };

  const grey = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < data.length; i += 4, p++) grey[p] = luma(data, i);

  const attempts = [];
  // The plain pass may call the page full-frame freely; the divided pass, which
  // can lift a dark background into the bright class, has to show paper at the border.
  for (const [lighting, prepare, checkBorder] of [
    ['plain', (g) => g, false],
    ['lighting divided out', (g) => divideOutLighting(g, width, height), true],
  ]) {
    const result = attempt(prepare(grey), width, height, checkBorder);
    attempts.push({ lighting, reason: result.reason, support: result.support });
    if (result.quad) return { quad: result.quad, attempts };
  }
  return { quad: null, attempts };
}

/**
 * Detect the page in an image, in that image's own pixel coordinates.
 *
 * Returns [topLeft, topRight, bottomRight, bottomLeft] of {x, y} — the same
 * shape and winding the corner editor and solveHomography already use — or null
 * when the page cannot be found with confidence.
 */
export function detectPageQuad(image) {
  return explainPageQuad(image).quad;
}
