import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectPageQuad, explainPageQuad, otsuThreshold, convexHull, largestQuad, edgeSupport,
} from '../src/detect.js';
import { blank, pageOnDesk, insideQuad, setPixel, getPixel } from './helpers/pixels.js';

const q = (...pts) => pts.map(([x, y]) => ({ x, y }));

/** Largest distance between corresponding corners, in pixels. */
const maxCornerError = (got, want) =>
  Math.max(...want.map((w, i) => Math.hypot(got[i].x - w.x, got[i].y - w.y)));

test('otsuThreshold separates two well-separated populations', () => {
  // The threshold is used as `grey > t`, so the correct answer for a two-valued
  // histogram is the top of the dark class, not a value floating between them.
  // Assert the property that matters: every pixel ends up on the right side.
  const grey = new Uint8Array(1000);
  grey.fill(40, 0, 400);
  grey.fill(220, 400);
  const t = otsuThreshold(grey);
  assert.ok(t >= 40 && t < 220, `threshold ${t} does not separate 40 from 220`);
  assert.equal(grey.filter((v) => v > t).length, 600, 'all the bright pixels, and only those');
});

test('otsuThreshold puts the split near the valley of a lopsided histogram', () => {
  // Nine parts dark to one part bright: the split must still follow the data
  // rather than drifting towards the larger class.
  const grey = new Uint8Array(1000);
  grey.fill(60, 0, 900);
  grey.fill(200, 900);
  const t = otsuThreshold(grey);
  assert.equal(grey.filter((v) => v > t).length, 100);
});

test('detects an axis-aligned page and returns corners in TL, TR, BR, BL order', () => {
  const want = q([40, 30], [360, 30], [360, 270], [40, 270]);
  const got = detectPageQuad(pageOnDesk(400, 300, want));
  assert.ok(got, 'a clear page should be detected');
  assert.ok(maxCornerError(got, want) <= 3,
    `corners off by ${maxCornerError(got, want).toFixed(1)}px: ${JSON.stringify(got)}`);
});

test('detects a page photographed at an angle', () => {
  // A believable hand-held capture: rotated a few degrees and keystoned, the
  // top edge further from the lens than the bottom.
  const want = q([70, 44], [338, 26], [370, 268], [46, 246]);
  const got = detectPageQuad(pageOnDesk(400, 300, want));
  assert.ok(got, 'a skewed page should still be detected');
  assert.ok(maxCornerError(got, want) <= 5,
    `corners off by ${maxCornerError(got, want).toFixed(1)}px: ${JSON.stringify(got)}`);
});

test('corner order follows the page, not the frame, when it is rotated', () => {
  // Rotated about 25 degrees. Deliberately not a symmetric diamond: at exactly
  // 45 degrees two corners tie on x+y and "top-left" stops being a well-defined
  // question, so asserting an assignment there would test nothing real.
  const want = q([140, 25], [375, 140], [260, 275], [25, 160]);
  const got = detectPageQuad(pageOnDesk(400, 300, want));
  assert.ok(got, 'a diamond-oriented page should be detected');
  assert.ok(maxCornerError(got, want) <= 5,
    `corners off by ${maxCornerError(got, want).toFixed(1)}px: ${JSON.stringify(got)}`);
});

test('gives up on a page with no contrast against the desk', () => {
  const flat = pageOnDesk(400, 300, q([40, 30], [360, 30], [360, 270], [40, 270]),
    { paper: 200, desk: 198, noise: 4 });
  assert.equal(detectPageQuad(flat), null);
});

test('gives up on a uniform image', () => {
  assert.equal(detectPageQuad(blank(200, 150, [210, 210, 210])), null);
});

test('gives up when the bright region is too small to be the page', () => {
  const small = pageOnDesk(400, 300, q([170, 130], [230, 130], [230, 170], [170, 170]));
  assert.equal(detectPageQuad(small), null);
});

test('gives up on a blank frame with nothing printed on it', () => {
  // A white page on a white desk: one brightness class and no print, so there
  // is nothing to say where the page is. The manual default is the honest answer.
  assert.equal(detectPageQuad(blank(400, 300, [235, 235, 235])), null);
});

test('a printed page that fills the whole frame comes back as the full frame', () => {
  // Shot edge to edge, no desk in view. Closing joins the text into the paper,
  // so the region is the whole frame. The old fallback was the inset default
  // quad, which cut the text off at the margins.
  const page = pageOnDesk(400, 300, q([0, 0], [399, 0], [399, 299], [0, 299]));
  for (let y0 = 20; y0 < 280; y0 += 14) {
    for (let y = y0; y < y0 + 4; y++) {
      for (let x = 20; x < 380; x++) if ((x >> 3) % 3) setPixel(page, x, y, [30, 30, 30]);
    }
  }
  assert.deepEqual(detectPageQuad(page), q([0, 0], [399, 0], [399, 299], [0, 299]));
});

test('a page held over a busy background is not called full-frame', () => {
  // Most of the frame is page, but a fine dark/grey poster shows round the
  // edge and a soft shadow falls across the page. The plain pass fails the edge
  // check; dividing out the lighting lifts the poster into the bright class and
  // closing knits it to the page, so the region fills the frame. The frame's
  // border is half poster, not paper, so the full frame must not come back.
  const want = q([14, 14], [385, 14], [385, 285], [14, 285]);
  const img = pageOnDesk(400, 300, want, { paper: 235, desk: 40 });
  for (let y = 0; y < 300; y++) {
    for (let x = 0; x < 400; x++) {
      if (!insideQuad(want, x + 0.5, y + 0.5) && (Math.floor(x / 3) + Math.floor(y / 3)) % 2 === 0) {
        setPixel(img, x, y, [120, 120, 120]);
      }
    }
  }
  for (let y0 = 30; y0 < 270; y0 += 14) {
    for (let y = y0; y < y0 + 4; y++) {
      for (let x = 30; x < 370; x++) if ((x >> 3) % 3) setPixel(img, x, y, [30, 30, 30]);
    }
  }
  const shadowed = shade(img, (x, y) => {
    const t = Math.max(0, Math.min(1, ((y / 300 - x / 400) + 0.12) / 0.24));
    return 1 - 0.6 * t * t * (3 - 2 * t);
  });
  const got = detectPageQuad(shadowed);
  if (got) {
    assert.ok(maxCornerError(got, want) <= 5,
      `a quad was returned, so it has to be the page: ${JSON.stringify(explainPageQuad(shadowed).attempts)}`);
  }
});

test('never returns a self-intersecting or reflected quad', () => {
  const want = q([70, 44], [338, 26], [370, 268], [46, 246]);
  const got = detectPageQuad(pageOnDesk(400, 300, want));
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const signs = [0, 1, 2, 3].map((i) =>
    Math.sign(cross(got[i], got[(i + 1) % 4], got[(i + 2) % 4])));
  assert.ok(signs.every((s) => s === signs[0]) && signs[0] !== 0,
    `quad must be convex and consistently wound, got turns ${signs}`);
});

test('survives a degenerately small image without throwing', () => {
  assert.doesNotThrow(() => detectPageQuad(blank(3, 2, [200, 200, 200])));
  assert.doesNotThrow(() => detectPageQuad(blank(1, 1, [10, 10, 10])));
});

// --- hardening: hull corners, closing, lighting, and the edge check ---------

/** Multiply every pixel by f(x, y) — a shadow falling on desk and page alike. */
const shade = (img, f) => {
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const [r, g, b] = getPixel(img, x, y);
      const m = f(x, y);
      setPixel(img, x, y, [r * m, g * m, b * m]);
    }
  }
  return img;
};

test('convexHull keeps only the outer corners of a filled square', () => {
  const pts = [];
  for (let y = 0; y <= 10; y++) for (let x = 0; x <= 10; x++) pts.push({ x, y });
  const hull = convexHull(pts);
  assert.equal(hull.length, 4);
  const key = (p) => `${p.x},${p.y}`;
  assert.deepEqual(hull.map(key).sort(), ['0,0', '0,10', '10,0', '10,10']);
});

test('largestQuad picks the four true corners out of a hull with extra vertices', () => {
  // A quad with its corners slightly chamfered, as a pixel region's hull is.
  const hull = convexHull([
    { x: 2, y: 0 }, { x: 98, y: 0 }, { x: 100, y: 2 }, { x: 100, y: 78 },
    { x: 98, y: 80 }, { x: 2, y: 80 }, { x: 0, y: 78 }, { x: 0, y: 2 }, { x: 50, y: 0 },
  ]);
  const quad = largestQuad(hull);
  assert.equal(quad.length, 4);
  for (const [cx, cy] of [[0, 0], [100, 0], [100, 80], [0, 80]]) {
    const nearest = Math.min(...quad.map((p) => Math.hypot(p.x - cx, p.y - cy)));
    assert.ok(nearest <= 3, `no corner of ${JSON.stringify(quad)} near (${cx},${cy})`);
  }
});

test('edgeSupport is high on the page edge and low on a quad drawn inside the paper', () => {
  const want = q([40, 30], [360, 30], [360, 270], [40, 270]);
  const img = pageOnDesk(400, 300, want);
  const level = new Float64Array(400 * 300);
  for (let p = 0; p < level.length; p++) level[p] = img.data[p * 4];
  const onEdge = edgeSupport(level, 400, 300, want, 3, 50);
  assert.ok(onEdge.every((v) => v > 0.9), `true quad support ${onEdge}`);
  const inside = edgeSupport(level, 400, 300, q([80, 60], [320, 60], [320, 240], [80, 240]), 3, 50);
  assert.ok(inside.every((v) => v < 0.1), `inner quad support ${inside}`);
});

/** A page on a desk with a fold shadow `width` px wide and 45% deep down x = 200. */
const creasedPage = (want, width) => {
  const img = pageOnDesk(400, 300, want);
  const x0 = 200 - Math.floor(width / 2);
  for (let y = 0; y < 300; y++) {
    for (let x = x0; x < x0 + width; x++) {
      if (!insideQuad(want, x + 0.5, y + 0.5)) continue;
      const [v] = getPixel(img, x, y);
      setPixel(img, x, y, [v * 0.55, v * 0.55, v * 0.55]);
    }
  }
  return img;
};

test('a dark crease across the page does not split it', () => {
  const want = q([60, 40], [340, 40], [340, 260], [60, 260]);
  const img = creasedPage(want, 5);
  const got = detectPageQuad(img);
  assert.ok(got, `a creased page should still be found: ${JSON.stringify(explainPageQuad(img).attempts)}`);
  assert.ok(maxCornerError(got, want) <= 3, `corners off by ${maxCornerError(got, want).toFixed(1)}px`);
});

test('a crease too wide to close is never mistaken for the page edge', () => {
  // Wider than the closing, so the mask does split in two. Half a page is a
  // perfectly good quad with a strong edge along the crease; only the far
  // probe, which finds paper again beyond the crease, can refuse it.
  // Big enough that each half alone passes the minimum-area check.
  const want = q([20, 15], [380, 15], [380, 285], [20, 285]);
  const got = detectPageQuad(creasedPage(want, 11));
  if (got) {
    assert.ok(maxCornerError(got, want) <= 5,
      `a quad was returned, so it has to be the whole page: off by ${maxCornerError(got, want).toFixed(1)}px`);
  }
});

test('a page half in soft shadow is found whole, not as its lit part', () => {
  const want = q([70, 44], [338, 26], [370, 268], [46, 246]);
  const img = shade(pageOnDesk(400, 300, want), (x, y) => {
    // Darkens towards the bottom-left, 45% at full depth, soft across ~70px.
    const t = Math.max(0, Math.min(1, ((y / 300 - x / 400) + 0.12) / 0.24));
    return 1 - 0.45 * t * t * (3 - 2 * t);
  });
  const got = detectPageQuad(img);
  assert.ok(got, `the page should be found: ${JSON.stringify(explainPageQuad(img).attempts)}`);
  assert.ok(maxCornerError(got, want) <= 5, `corners off by ${maxCornerError(got, want).toFixed(1)}px`);
});

test('a page on a nearly-white desk is found', () => {
  const want = q([60, 40], [340, 40], [340, 260], [60, 260]);
  const got = detectPageQuad(pageOnDesk(400, 300, want, { paper: 228, desk: 205, noise: 3 }));
  assert.ok(got, 'a 23-level step is a real edge, if a faint one');
  assert.ok(maxCornerError(got, want) <= 3, `corners off by ${maxCornerError(got, want).toFixed(1)}px`);
});

test('a page whose corner runs out of the frame gets that corner at the frame edge', () => {
  // The bottom-left corner is at x = -20, outside the photo.
  const want = q([80, 30], [360, 40], [350, 270], [-20, 250]);
  const got = detectPageQuad(pageOnDesk(400, 300, want));
  assert.ok(got, 'the page is still clearly there');
  assert.ok(maxCornerError(got.slice(0, 3), want.slice(0, 3)) <= 3,
    `in-frame corners off by ${maxCornerError(got.slice(0, 3), want.slice(0, 3)).toFixed(1)}px`);
  assert.ok(got[3].x === 0 && Math.abs(got[3].y - 250) <= 6, `clipped corner at ${JSON.stringify(got[3])}`);
});

test('returns null rather than a wrong quad when the page touches bright clutter', () => {
  // Paper-white tiles of a patterned cloth touch the page, so the brightest
  // region is page and tiles fused. The old detector returned that blob's
  // corners with confidence; the edge check must refuse it.
  const want = q([110, 70], [290, 70], [290, 230], [110, 230]);
  const img = pageOnDesk(400, 300, want, { paper: 235, desk: 60 });
  for (let y = 0; y < 300; y++) {
    for (let x = 0; x < 400; x++) {
      if (insideQuad(want, x + 0.5, y + 0.5)) continue;
      if ((Math.floor(x / 50) + Math.floor(y / 50)) % 2 === 0) setPixel(img, x, y, [232, 232, 232]);
    }
  }
  const got = detectPageQuad(img);
  if (got) {
    assert.ok(maxCornerError(got, want) <= 5,
      `a quad was returned, so it has to be the page: off by ${maxCornerError(got, want).toFixed(1)}px`);
  }
});

test('explainPageQuad says why it gave up', () => {
  const { quad, attempts } = explainPageQuad(blank(200, 150, [210, 210, 210]));
  assert.equal(quad, null);
  assert.ok(attempts.length >= 1 && attempts.every((a) => typeof a.reason === 'string'));
});

// --- the edge attempt: pages the brightness attempts cannot isolate -----------

/**
 * Pages lying in a wire basket: bright 2px wires every 12px on a dark floor,
 * touching the pages all round. The wires join everything bright into one
 * region that is nothing like a quad, so both brightness attempts give up; the
 * pages' own straight sides are still there for the edge attempt. `white(x, y)`
 * marks background that is paper-white instead.
 */
const basket = (pages, white = () => false) => {
  const img = blank(400, 300, [50, 50, 50]);
  for (let y = 0; y < 300; y++) {
    for (let x = 0; x < 400; x++) {
      const j = ((x * 73856093) ^ (y * 19349663)) % 9 - 4;
      let v = 50 + j;
      if (pages.some((p) => insideQuad(p, x + 0.5, y + 0.5)) || white(x + 0.5, y + 0.5)) v = 240 + j;
      else if (x % 12 < 2 || y % 12 < 2) v = 215;
      setPixel(img, x, y, [v, v, v]);
    }
  }
  return img;
};

test('a page on a busy wire background is found by its edges', () => {
  const want = q([95, 62], [318, 40], [338, 236], [78, 250]);
  const { quad, attempts } = explainPageQuad(basket([want]));
  assert.ok(attempts[0].reason && attempts[1].reason, 'both brightness attempts should give up here');
  assert.ok(quad, `the page should be found by its edges: ${JSON.stringify(attempts)}`);
  assert.equal(attempts.at(-1).lighting, 'plain, edges');
  assert.ok(maxCornerError(quad, want) <= 3, `corners off by ${maxCornerError(quad, want).toFixed(1)}px: ${JSON.stringify(quad)}`);
});

test('the edge attempt returns null when one side of the page has no edge', () => {
  // The same page, but everything below the line of its bottom side is a
  // paper-white cloth. That line is a real edge out on the cloth, so the edge
  // attempt does have four lines; along the page itself it is white on white.
  // Three real sides and a guessed fourth is not a page found.
  const want = q([95, 62], [318, 40], [338, 236], [78, 250]);
  const belowBottom = (x, y) => (y - 250) * (338 - 78) - (236 - 250) * (x - 78) > 0;
  const { quad, attempts } = explainPageQuad(basket([want], belowBottom));
  assert.equal(quad, null, `no quad should be returned: ${JSON.stringify(attempts)}`);
  assert.match(attempts.at(-1).reason, /^no quad of [4-9] straight edges/);
});

test('the edge attempt returns null when two different pages both pass', () => {
  // Two equal sheets side by side: each is a perfectly good quad, and which
  // one the user meant is a guess.
  const a = q([30, 60], [180, 45], [192, 240], [42, 252]);
  const b = q([215, 50], [365, 62], [355, 255], [205, 245]);
  const { quad, attempts } = explainPageQuad(basket([a, b]));
  assert.equal(quad, null, `no quad should be returned: ${JSON.stringify(attempts)}`);
  assert.match(attempts.at(-1).reason, /^two different edge quads pass/);
});

test('a page the brightness attempts find never reaches the edge attempt', () => {
  const want = q([70, 44], [338, 26], [370, 268], [46, 246]);
  const { quad, attempts } = explainPageQuad(pageOnDesk(400, 300, want));
  assert.ok(quad);
  assert.ok(attempts.every((a) => a.lighting !== 'plain, edges'));
});
