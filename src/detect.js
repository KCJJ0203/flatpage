/**
 * Finding the page in a photograph.
 *
 * This is deliberately not general-purpose quadrilateral detection. The app
 * only ever sees one kind of scene: a bright sheet of paper against a darker
 * surround. Leaning on that lets the main path be a histogram, a flood fill and
 * a convex hull, with a small Sobel-and-Hough line finder behind it for busy
 * backgrounds — no contour tracing, no dependency.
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
 * Only if both fail, a third attempt looks for the outline instead of the
 * blob (see "the edge attempt" below): straight edges, the quads they make,
 * and the same edge check on the best of them. That finds a page on a busy
 * surface that the brightness attempts cannot isolate, and leaves every page
 * they do find exactly where they found it.
 *
 * Known limitation: a page whose own edge is in deep shadow, that runs out of
 * the frame on more than a corner, or whose outline is darker than the desk
 * round it (a notebook's cover rim on a white table), is not found — it is
 * reported as not found, which is the point.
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

// --- the edge attempt ---------------------------------------------------------
//
// The two attempts above find the page as the brightest blob, which fails when
// it is not: a page on a patterned cloth, in a wire basket, beside another
// sheet. This one looks for the page's outline instead: Sobel edges, straight
// lines through them (a Hough transform), and every quad four of those lines
// make, ranked by how much of each side the edges actually cover. The best
// quads then face exactly the honesty check the brightness attempts face —
// edgeSupport, the same offset, the same step, MIN_SUPPORT on every side — so
// a quad from here is held to the same bar as one from there.

/**
 * Below this share of the frame an edge-found quad is not believed. Lower than
 * MIN_AREA: a small bright blob is often not a page, but four straight sides
 * with a paper/desk step under each are, and a page shot from further off (one
 * lying in a shopping basket, say) covers well under a quarter of the frame.
 */
const EDGE_MIN_AREA = 0.1;
/**
 * Each edge pixel votes for lines within this many degrees of its own gradient
 * direction. Where clutter touches a page side it bends the gradient there by
 * tens of degrees; a wide vote still lands those pixels on the side's line.
 */
const HOUGH_SPREAD = 10;
/** Lines kept from the Hough transform. */
const MAX_LINES = 24;
/** A line needs this many edge pixels, as a fraction of the short edge. */
const MIN_LINE_VOTES = 0.1;
/** An edge pixel belongs to a line when it is this close (px) and its gradient this close to the line's normal. */
const LINE_BAND = 1.5;
const LINE_ANGLE = (12 * Math.PI) / 180;
/** Every side of a candidate needs this much of its in-frame length on edge pixels of its line. */
const MIN_COVERAGE = 0.5;
/** Corners may lie this far outside the frame (a page running out of shot), as a fraction of the frame. */
const CORNER_SLACK = 0.15;
/** Each corner's angle must be within this of a right angle: perspective bends them, it does not flatten them. */
const MAX_CORNER_SKEW = (60 * Math.PI) / 180;
/** How many of the best-covered candidates are put through edgeSupport. */
const MAX_GATED = 40;
/**
 * A second passing quad with this share of the winner's covered edge length,
 * and a corner this far (fraction of the short edge) from the winner's, makes
 * the answer ambiguous. Closer than that it is the same outline found twice.
 */
const RIVAL_SCORE = 0.8;
const RIVAL_DISTANCE = 0.05;

/** Global Otsu split of a grey image: the threshold and the gap between the two class means. */
function otsuSplit(grey) {
  const threshold = otsuThreshold(grey);
  let sumBright = 0, countBright = 0, sumDark = 0, countDark = 0;
  for (let p = 0; p < grey.length; p++) {
    if (grey[p] > threshold) { sumBright += grey[p]; countBright++; }
    else { sumDark += grey[p]; countDark++; }
  }
  if (countBright === 0 || countDark === 0) return { threshold, separation: 0 };
  return { threshold, separation: sumBright / countBright - sumDark / countDark };
}

/**
 * Thin edges: Sobel on `level` smoothed once more, kept where the magnitude is at
 * least minMag and a local maximum across the edge, and only where the edge is
 * a step of the kind edgeSupport looks for: `level` `offset` px to the bright
 * side beats the dark side, near and FAR_PROBE times further, by `step`.
 * That throws out the two edges of every thin line (a wire, a pen stroke, a
 * crease) before they can vote, so a busy background does not drown the page.
 * Returns parallel arrays of x, y and gradient angle (radians, (-pi, pi]).
 */
function edgePixels(grey, level, width, height, minMag, offset, step) {
  const s = boxMean(level, width, height, 1);
  const n = width * height;
  const gx = new Float32Array(n);
  const gy = new Float32Array(n);
  const mag = new Float32Array(n);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const p = y * width + x;
      const a = s[p - width - 1], b = s[p - width], c = s[p - width + 1];
      const d = s[p - 1], f = s[p + 1];
      const g = s[p + width - 1], h = s[p + width], k = s[p + width + 1];
      const vx = c + 2 * f + k - a - 2 * d - g;
      const vy = g + 2 * h + k - a - 2 * b - c;
      gx[p] = vx; gy[p] = vy; mag[p] = Math.hypot(vx, vy);
    }
  }
  const xs = [], ys = [], angles = [];
  for (let y = 2; y < height - 2; y++) {
    for (let x = 2; x < width - 2; x++) {
      const p = y * width + x;
      const m = mag[p];
      if (m < minMag) continue;
      // Neighbours along the gradient, quantised to the nearest of 4 directions.
      const ax = Math.abs(gx[p]), ay = Math.abs(gy[p]);
      let q;
      if (ay * 2.414 < ax) q = 1;
      else if (ax * 2.414 < ay) q = width;
      else q = gx[p] * gy[p] > 0 ? width + 1 : width - 1;
      if (m < mag[p - q] || m <= mag[p + q]) continue;
      const ux = gx[p] / m, uy = gy[p] / m;
      const at = (d) => {
        const sx = Math.round(x + ux * d), sy = Math.round(y + uy * d);
        return sx < 0 || sy < 0 || sx >= width || sy >= height ? null : level[sy * width + sx];
      };
      const bright = at(offset), dark = at(-offset), far = at(-offset * FAR_PROBE);
      if (bright === null || dark === null || bright - dark < step) continue;
      if (far !== null && bright - far < step) continue;
      xs.push(x); ys.push(y); angles.push(Math.atan2(gy[p], gx[p]));
    }
  }
  return { xs, ys, angles };
}

/**
 * Straight lines through the edge pixels. Each pixel votes only near its own
 * gradient direction, so a textured background spreads its votes thinly while
 * a long straight side piles them up. Each peak is then re-fitted by least
 * squares to the edge pixels along it, and given a coverage profile: which
 * 1px steps along the line actually have an edge pixel on it.
 */
function findLines(edges, width, height, minVotes) {
  const NT = 180;
  const diag = Math.ceil(Math.hypot(width, height));
  // 2px distance bins: a long side a fraction of a degree off its bin's angle
  // still lands in one or two of them rather than smearing across four.
  const NR = diag + 1;
  const cos = new Float64Array(NT), sin = new Float64Array(NT);
  for (let t = 0; t < NT; t++) { cos[t] = Math.cos((t * Math.PI) / NT); sin[t] = Math.sin((t * Math.PI) / NT); }
  const acc = new Int32Array(NT * NR);
  const { xs, ys, angles } = edges;
  for (let e = 0; e < xs.length; e++) {
    let phi = angles[e];
    if (phi < 0) phi += Math.PI;
    const t0 = Math.round((phi / Math.PI) * NT);
    for (let dt = -HOUGH_SPREAD; dt <= HOUGH_SPREAD; dt++) {
      const t = (t0 + dt + NT) % NT;
      acc[t * NR + Math.round((xs[e] * cos[t] + ys[e] * sin[t] + diag) / 2)]++;
    }
  }

  const peaks = [];
  for (let t = 0; t < NT; t++) {
    for (let r = 0; r < NR; r++) {
      const v = acc[t * NR + r];
      if (v < minVotes) continue;
      let isMax = true;
      for (let dt = -2; dt <= 2 && isMax; dt++) {
        const tt = t + dt;
        if (tt < 0 || tt >= NT) continue;
        for (let dr = -2; dr <= 2; dr++) {
          const rr = r + dr;
          if ((dt || dr) && rr >= 0 && rr < NR && acc[tt * NR + rr] > v) { isMax = false; break; }
        }
      }
      if (isMax) peaks.push({ t, r: r * 2 - diag, v });
    }
  }
  peaks.sort((a, b) => b.v - a.v);

  const lines = [];
  for (const pk of peaks) {
    if (lines.length >= MAX_LINES) break;
    const theta = (pk.t * Math.PI) / NT;
    let nx = Math.cos(theta), ny = Math.sin(theta), rho = pk.r;
    // Least-squares refit to the pixels on it, twice (the second pass on the refined line).
    let members = [];
    for (let pass = 0; pass < 2; pass++) {
      members = [];
      for (let e = 0; e < xs.length; e++) {
        if (Math.abs(xs[e] * nx + ys[e] * ny - rho) > LINE_BAND + (pass ? 0 : 1)) continue;
        let da = Math.abs(angles[e] - Math.atan2(ny, nx)) % (2 * Math.PI);
        if (da > Math.PI) da = 2 * Math.PI - da;
        if (Math.min(da, Math.PI - da) > LINE_ANGLE) continue;
        members.push({ x: xs[e], y: ys[e], a: angles[e] });
      }
      if (members.length < minVotes / 2) break;
      const fit = fitLine(members);
      nx = -fit.dy; ny = fit.dx;
      rho = fit.px * nx + fit.py * ny;
    }
    if (members.length < minVotes / 2) continue;
    // Canonical form: normal angle in [0, pi).
    if (ny < 0 || (ny === 0 && nx < 0)) { nx = -nx; ny = -ny; rho = -rho; }
    const dup = lines.some((l) => Math.abs(l.nx * nx + l.ny * ny) > Math.cos((3 * Math.PI) / 180)
      && Math.abs(l.rho - rho * Math.sign(l.nx * nx + l.ny * ny)) < 4);
    if (dup) continue;
    // Coverage profiles along the direction (-ny, nx), measured from the foot
    // of the normal: one for edges brighter on the +normal side, one for the
    // other. A page side only counts the edges that are brighter on its inside.
    const covered = [new Uint8Array(2 * diag + 1), new Uint8Array(2 * diag + 1)];
    for (const m of members) {
      const side = Math.cos(m.a) * nx + Math.sin(m.a) * ny > 0 ? 0 : 1;
      // Both neighbouring 1px steps: on a diagonal side the pixels are up to sqrt(2) apart.
      const s = -m.x * ny + m.y * nx + diag;
      covered[side][Math.floor(s)] = 1;
      covered[side][Math.ceil(s)] = 1;
    }
    const prefix = covered.map((c) => {
      const p = new Int32Array(c.length + 1);
      for (let i = 0; i < c.length; i++) p[i + 1] = p[i] + c[i];
      return p;
    });
    lines.push({ nx, ny, rho, prefix, diag });
  }
  return lines;
}

function meet(l1, l2) {
  const det = l1.nx * l2.ny - l1.ny * l2.nx;
  if (Math.abs(det) < 1e-6) return null;
  return { x: (l1.rho * l2.ny - l2.rho * l1.ny) / det, y: (l2.rho * l1.nx - l1.rho * l2.nx) / det };
}

/**
 * Share of the in-frame part of side a→b (lying on `line`) that has edge
 * pixels under it brighter towards `inside`, and that in-frame length.
 * Clipping to the frame keeps a page that runs out of shot from being
 * punished for the part nobody can see.
 */
function sideCoverage(line, a, b, inside, width, height) {
  const prefix = line.prefix[inside.x * line.nx + inside.y * line.ny > line.rho ? 0 : 1];
  // Clip the segment to the frame (Liang-Barsky).
  let t0 = 0, t1 = 1;
  const dx = b.x - a.x, dy = b.y - a.y;
  for (const [p, q] of [[-dx, a.x], [dx, width - 1 - a.x], [-dy, a.y], [dy, height - 1 - a.y]]) {
    if (p === 0) { if (q < 0) return { coverage: 0, length: 0 }; continue; }
    const r = q / p;
    if (p < 0) { if (r > t1) return { coverage: 0, length: 0 }; if (r > t0) t0 = r; }
    else { if (r < t0) return { coverage: 0, length: 0 }; if (r < t1) t1 = r; }
  }
  const along = (pt) => -pt.x * line.ny + pt.y * line.nx;
  const sa = along({ x: a.x + dx * t0, y: a.y + dy * t0 });
  const sb = along({ x: a.x + dx * t1, y: a.y + dy * t1 });
  const lo = Math.max(0, Math.round(Math.min(sa, sb)) + line.diag);
  const hi = Math.min(prefix.length - 1, Math.round(Math.max(sa, sb)) + line.diag);
  const length = hi - lo;
  if (length <= 0) return { coverage: 0, length: 0 };
  return { coverage: (prefix[hi] - prefix[lo]) / length, length };
}

/**
 * The edge attempt: { quad, support } or { quad: null, reason }.
 * `split` is the plain image's Otsu split, which sets the edge check's step
 * exactly as it does for the brightness attempts.
 */
function edgeAttempt(grey, width, height, split) {
  const { separation } = split;
  if (separation < MIN_SEPARATION) return { quad: null, reason: `separation ${separation.toFixed(0)} < ${MIN_SEPARATION}` };
  const shortEdge = Math.min(width, height);
  const step = separation * EDGE_STEP;
  const level = boxMean(grey, width, height, 1);
  const offset = Math.max(2, Math.round(shortEdge * EDGE_OFFSET));
  // A step of height s reads about 2.2s through the smoothing and Sobel; ask
  // for half the step the honesty check will demand, so faint sides still vote.
  const edges = edgePixels(grey, level, width, height, 2.2 * step * 0.5, offset, step);
  const lines = findLines(edges, width, height, Math.max(12, shortEdge * MIN_LINE_VOTES));
  if (lines.length < 4) return { quad: null, reason: `${lines.length} straight edges < 4` };

  const frame = width * height;
  const slackX = width * CORNER_SLACK, slackY = height * CORNER_SLACK;
  const minSide = shortEdge * 0.1;
  const candidates = [];
  const L = lines.length;
  // Every corner two lines could make, worked out once. Lines that cross at
  // less than 90 - MAX_CORNER_SKEW degrees, or outside the frame and its
  // slack, cannot be neighbouring sides; the corner angle of a quad is the
  // angle its two lines cross at, so this is the whole angle check.
  const minCross = Math.cos(Math.PI / 2 - MAX_CORNER_SKEW);
  const cornerAt = new Array(L * L).fill(null);
  for (let i = 0; i < L; i++) {
    for (let j = i + 1; j < L; j++) {
      if (Math.abs(lines[i].nx * lines[j].nx + lines[i].ny * lines[j].ny) > minCross) continue;
      const c = meet(lines[i], lines[j]);
      if (!c || c.x < -slackX || c.y < -slackY || c.x > width - 1 + slackX || c.y > height - 1 + slackY) continue;
      cornerAt[i * L + j] = cornerAt[j * L + i] = c;
    }
  }
  const tryQuad = (order) => {
    const c0 = cornerAt[order[3] * L + order[0]];
    const c1 = cornerAt[order[0] * L + order[1]];
    const c2 = cornerAt[order[1] * L + order[2]];
    const c3 = cornerAt[order[2] * L + order[3]];
    if (!c0 || !c1 || !c2 || !c3) return;
    const corners = [c0, c1, c2, c3];
    if (!isConvex(corners)) return;
    const area = quadArea(corners);
    if (area < EDGE_MIN_AREA * frame || area > MAX_AREA * frame) return;
    const centre = { x: (corners[0].x + corners[1].x + corners[2].x + corners[3].x) / 4, y: (corners[0].y + corners[1].y + corners[2].y + corners[3].y) / 4 };
    let covered = 0;
    let worst = 1;
    for (let i = 0; i < 4; i++) {
      // Side i runs from corner i to corner i+1 along line order[i].
      const s = sideCoverage(lines[order[i]], corners[i], corners[(i + 1) % 4], centre, width, height);
      if (s.length < minSide) return;
      worst = Math.min(worst, s.coverage);
      covered += s.coverage * s.length;
    }
    if (worst < MIN_COVERAGE) return;
    candidates.push({ quad: corners, score: covered, worst });
  };
  for (let a = 0; a < L; a++) {
    for (let b = a + 1; b < L; b++) {
      for (let c = b + 1; c < L; c++) {
        for (let d = c + 1; d < L; d++) {
          // The three ways to split four lines into two pairs of opposite sides.
          tryQuad([a, c, b, d]);
          tryQuad([a, b, c, d]);
          tryQuad([a, b, d, c]);
        }
      }
    }
  }
  if (!candidates.length) return { quad: null, reason: `no quad of ${L} straight edges has every side ${MIN_COVERAGE * 100}% on an edge` };

  // The honesty check, unchanged: edgeSupport with the brightness attempts'
  // offset, step and MIN_SUPPORT. On top of it, the paper has to fill the quad
  // as the bright region has to fill its quad there (MIN_FILL), and the best
  // quad must be the only one: if a clearly different quad passes with nearly
  // as much edge under it, which of the two is the page is a guess, and null
  // is the honest answer.
  candidates.sort((p, q) => q.score - p.score);
  let closest = null;
  const passed = [];
  for (const cand of candidates.slice(0, MAX_GATED)) {
    const quad = orderCorners(cand.quad);
    const support = edgeSupport(level, width, height, quad, offset, step);
    if (!closest || Math.min(...support) > Math.min(...closest.support)) closest = { quad, support };
    if (Math.min(...support) < MIN_SUPPORT) continue;
    const fill = paperShare(grey, width, height, quad, split.threshold);
    if (fill < MIN_FILL) { closest = { quad, support, fill }; continue; }
    passed.push({ quad, support, score: cand.score });
  }
  if (!passed.length) {
    return {
      quad: null,
      reason: closest.fill !== undefined
        ? `${candidates.length} edge quads, best passes the edge check but only ${closest.fill.toFixed(2)} of it is paper < ${MIN_FILL}`
        : `${candidates.length} edge quads, best edge support ${closest.support.map((v) => v.toFixed(2)).join('/')} (a side below ${MIN_SUPPORT})`,
    };
  }
  const [win] = passed;
  const apart = shortEdge * RIVAL_DISTANCE;
  const rival = passed.find((p) => p.score >= win.score * RIVAL_SCORE
    && p.quad.some((c, i) => Math.hypot(c.x - win.quad[i].x, c.y - win.quad[i].y) > apart));
  if (rival) {
    const fmt = (q) => q.map((c) => `${c.x.toFixed(0)},${c.y.toFixed(0)}`).join(' ');
    return { quad: null, reason: `two different edge quads pass: ${fmt(win.quad)} and ${fmt(rival.quad)}` };
  }
  const clamp = (v, hi) => Math.max(0, Math.min(hi, v));
  return { quad: win.quad.map((p) => ({ x: clamp(p.x, width - 1), y: clamp(p.y, height - 1) })), support: win.support };
}

/** Share of the in-frame pixels inside a convex quad that are on the paper side of the Otsu threshold. */
function paperShare(grey, width, height, quad, threshold) {
  const xs = quad.map((p) => p.x);
  const ys = quad.map((p) => p.y);
  const x0 = Math.max(0, Math.floor(Math.min(...xs))), x1 = Math.min(width - 1, Math.ceil(Math.max(...xs)));
  const y0 = Math.max(0, Math.floor(Math.min(...ys))), y1 = Math.min(height - 1, Math.ceil(Math.max(...ys)));
  // orderCorners winds the quad clockwise on screen, so inside is where every cross product is >= 0.
  let inside = 0, paper = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      let ok = true;
      for (let i = 0; i < 4 && ok; i++) {
        const a = quad[i], b = quad[(i + 1) % 4];
        if ((b.x - a.x) * (y + 0.5 - a.y) - (b.y - a.y) * (x + 0.5 - a.x) < 0) ok = false;
      }
      if (!ok) continue;
      inside++;
      if (grey[y * width + x] > threshold) paper++;
    }
  }
  return inside ? paper / inside : 0;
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
  // Only when brightness found nothing, so every page found before is found the same way.
  const result = edgeAttempt(grey, width, height, otsuSplit(grey));
  attempts.push({ lighting: 'plain, edges', reason: result.reason, support: result.support });
  if (result.quad) return { quad: result.quad, attempts };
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
