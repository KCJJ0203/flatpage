import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toGreyscale, adaptiveThreshold, colourBoost, flattenIllumination, applyMode } from '../src/enhance.js';
import { blank, colourChart, fillRect, getPixel, setPixel, syntheticPage } from './helpers/pixels.js';

test('toGreyscale sets all three channels to the same luminance', () => {
  const img = colourChart(20, 20);
  const out = toGreyscale(img);
  for (let y = 0; y < 20; y += 5) {
    for (let x = 0; x < 20; x += 5) {
      const [r, g, b, a] = getPixel(out, x, y);
      assert.equal(r, g);
      assert.equal(g, b);
      assert.equal(a, 255);
    }
  }
});

test('toGreyscale weights green most heavily (Rec. 601 luma)', () => {
  const img = blank(2, 1, [0, 255, 0]);
  const green = getPixel(toGreyscale(img), 0, 0)[0];
  const red = getPixel(toGreyscale(blank(2, 1, [255, 0, 0])), 0, 0)[0];
  const blue = getPixel(toGreyscale(blank(2, 1, [0, 0, 255])), 0, 0)[0];
  assert.ok(green > red && red > blue, `expected green > red > blue, got ${green} ${red} ${blue}`);
});

test('toGreyscale does not mutate its input', () => {
  const img = colourChart(10, 10);
  const before = getPixel(img, 2, 2);
  toGreyscale(img);
  assert.deepEqual(getPixel(img, 2, 2), before);
});

test('adaptiveThreshold outputs only pure black and pure white', () => {
  const { img } = syntheticPage(160, 120);
  const out = adaptiveThreshold(img);
  for (let i = 0; i < out.data.length; i += 4) {
    assert.ok(out.data[i] === 0 || out.data[i] === 255,
      `expected 0 or 255, got ${out.data[i]} at byte ${i}`);
    assert.equal(out.data[i + 1], out.data[i]);
    assert.equal(out.data[i + 2], out.data[i]);
    assert.equal(out.data[i + 3], 255);
  }
});

test('adaptiveThreshold turns unevenly lit paper white in BOTH the bright and dim corners', () => {
  const { img } = syntheticPage(160, 120, { shading: 110 });
  const out = adaptiveThreshold(img);
  // Sample paper away from any stroke.
  for (const [x, y] of [[5, 5], [154, 5], [5, 114], [154, 114], [80, 80]]) {
    assert.equal(getPixel(out, x, y)[0], 255,
      `paper at (${x},${y}) should be white after thresholding`);
  }
});

test('adaptiveThreshold keeps strokes black in the dim corner too', () => {
  const { img } = syntheticPage(160, 120, { shading: 110 });
  const out = adaptiveThreshold(img);
  assert.equal(getPixel(out, 80, 21)[0], 0, 'stroke in the bright half should survive');
  assert.equal(getPixel(out, 80, 96)[0], 0, 'stroke in the dim half should survive');
});

test('adaptiveThreshold recovers most stroke pixels and invents few', () => {
  const { img, strokes } = syntheticPage(200, 150, { shading: 100 });
  const out = adaptiveThreshold(img);

  let hit = 0;
  let falsePositive = 0;
  for (let y = 0; y < 150; y++) {
    for (let x = 0; x < 200; x++) {
      const isBlack = getPixel(out, x, y)[0] === 0;
      const isStroke = strokes.has(y * 200 + x);
      if (isStroke && isBlack) hit++;
      if (!isStroke && isBlack) falsePositive++;
    }
  }
  const recall = hit / strokes.size;
  assert.ok(recall > 0.9, `expected to recover >90% of strokes, got ${(recall * 100).toFixed(1)}%`);
  assert.ok(falsePositive < strokes.size * 0.35,
    `too much speckle: ${falsePositive} false black pixels against ${strokes.size} real ones`);
});

// This pins the shortEdge/20 branch of defaultWindow, which no other test in
// this file exercises: every other fixture is 200px or less on the short
// edge, so defaultWindow's floor of 15 always wins there and the scaling
// formula is never actually run. At a realistic page size the formula is
// load-bearing — a fixed small window is not wide enough to see past the
// lighting gradient across a full page, so it under-recovers ink relative to
// a window that scales with the page.
test('adaptiveThreshold at page scale: the scaled window recovers strokes that a small fixed window misses', () => {
  const width = 1200;
  const height = 900;
  // Strokes scaled up proportionally (6x, matching the 1200x900 : 200x150
  // scale-up) so they read as page-scale ink rather than hairlines that
  // would vanish under any window size.
  const { img, strokes } = syntheticPage(width, height, { shading: 100, strokeWidth: 18 });

  const recallOf = (out) => {
    let hit = 0;
    let falsePositive = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const isBlack = getPixel(out, x, y)[0] === 0;
        const isStroke = strokes.has(y * width + x);
        if (isStroke && isBlack) hit++;
        if (!isStroke && isBlack) falsePositive++;
      }
    }
    return { recall: hit / strokes.size, falsePositive };
  };

  const withDefaultWindow = recallOf(adaptiveThreshold(img));
  assert.ok(withDefaultWindow.recall > 0.9,
    `expected default (scaled) window to recover >90% of strokes, got ${(withDefaultWindow.recall * 100).toFixed(1)}%`);
  assert.ok(withDefaultWindow.falsePositive < strokes.size * 0.35,
    `too much speckle at default window: ${withDefaultWindow.falsePositive} false black pixels against ${strokes.size} real ones`);

  const withFixedSmallWindow = recallOf(adaptiveThreshold(img, { windowSize: 15 }));
  assert.ok(withFixedSmallWindow.recall < 0.8,
    `expected a fixed windowSize:15 to be materially worse than the scaled default at page scale, ` +
    `got ${(withFixedSmallWindow.recall * 100).toFixed(1)}% (default window scored ${(withDefaultWindow.recall * 100).toFixed(1)}%)`);
});

test('adaptiveThreshold does not speckle a blank page', () => {
  const img = blank(120, 120, [235, 235, 235]);
  const out = adaptiveThreshold(img);
  let black = 0;
  for (let i = 0; i < out.data.length; i += 4) if (out.data[i] === 0) black++;
  assert.ok(black < 20, `a blank page should stay blank, got ${black} black pixels`);
});

test('colourBoost lifts a dull background towards white without clipping ink', () => {
  const img = blank(40, 40, [200, 198, 190]);
  setPixel(img, 20, 20, [30, 30, 30]);
  const out = colourBoost(img);
  const bg = getPixel(out, 5, 5);
  assert.ok(bg[0] > 240 && bg[1] > 240 && bg[2] > 240,
    `background should approach white, got ${bg.slice(0, 3)}`);
  assert.ok(getPixel(out, 20, 20)[0] < 90, 'ink must stay dark');
});

test('applyMode dispatches to the right transform', () => {
  const img = colourChart(20, 20);
  assert.deepEqual(getPixel(applyMode(img, 'original'), 3, 3), getPixel(img, 3, 3));
  const grey = getPixel(applyMode(img, 'grey'), 3, 3);
  assert.equal(grey[0], grey[1]);
  const scan = applyMode(img, 'scan');
  assert.ok(scan.data[0] === 0 || scan.data[0] === 255);
  assert.doesNotThrow(() => applyMode(img, 'colour'));
});

test('applyMode rejects an unknown mode', () => {
  assert.throws(() => applyMode(colourChart(4, 4), 'sepia'), /unknown mode/i);
});

// --- illumination flattening ---------------------------------------------
//
// The defect these cover: a photographed page is lit unevenly, and a single
// global scale per channel cannot correct a gradient. On the synthetic page
// below colourBoost alone moves the corner-to-corner spread from 87 to 78 —
// the page still reads dingy at the dim end.

/** Rec. 601 luma at one pixel, for probing paper level away from any stroke. */
const level = (img, x, y) => {
  const i = (y * img.width + x) * 4;
  return (img.data[i] * 299 + img.data[i + 1] * 587 + img.data[i + 2] * 114) / 1000;
};

/** Paper level at the four corners, which is where a gradient is most visible. */
const cornerLevels = (img) => [
  level(img, 5, 5),
  level(img, img.width - 6, 5),
  level(img, 5, img.height - 6),
  level(img, img.width - 6, img.height - 6),
].map(Math.round);

test('flattenIllumination evens out a lighting gradient across the page', () => {
  const { img } = syntheticPage(400, 300);
  const before = cornerLevels(img);
  assert.ok(Math.max(...before) - Math.min(...before) > 60,
    `fixture must actually be unevenly lit, got ${before}`);

  const after = cornerLevels(flattenIllumination(img));
  const spread = Math.max(...after) - Math.min(...after);
  assert.ok(spread <= 6, `corners should end up level, got ${after} (spread ${spread})`);
  assert.ok(Math.min(...after) >= 245, `paper should read white, got ${after}`);
});

test('flattenIllumination keeps ink dark while lifting the paper', () => {
  const { img, strokes } = syntheticPage(400, 300);
  const out = flattenIllumination(img);
  let lifted = 0;
  for (const p of strokes) {
    const x = p % img.width;
    const y = (p - x) / img.width;
    if (level(out, x, y) > 140) lifted++;
  }
  assert.ok(lifted / strokes.size < 0.02,
    `ink must stay dark, ${lifted} of ${strokes.size} stroke pixels washed out`);
});

test('flattenIllumination caps its gain so a large dark region is not washed out', () => {
  // A quarter-page black block drags the local background down. Without a gain
  // cap the correction would divide it back up to white and erase it.
  const img = blank(200, 200, [250, 250, 250]);
  fillRect(img, 0, 0, 100, 100, [20, 20, 20]);
  const out = flattenIllumination(img);
  assert.ok(level(out, 50, 50) < 60,
    `the black block must survive, got ${Math.round(level(out, 50, 50))}`);
});

test('flattenIllumination does not mutate its input', () => {
  const { img } = syntheticPage(80, 60);
  const before = getPixel(img, 40, 30);
  flattenIllumination(img);
  assert.deepEqual(getPixel(img, 40, 30), before);
});

test('colour mode flattens the lighting before boosting the paper', () => {
  const { img } = syntheticPage(400, 300);
  const after = cornerLevels(applyMode(img, 'colour'));
  const spread = Math.max(...after) - Math.min(...after);
  assert.ok(spread <= 6, `colour mode should not leave a gradient, got ${after} (spread ${spread})`);
});

test('original mode is left untouched by flattening', () => {
  const { img } = syntheticPage(120, 90);
  assert.deepEqual(cornerLevels(applyMode(img, 'original')), cornerLevels(img));
});

// --- Scan background normalisation ---------------------------------------
//
// The defect these cover (docs/findings, 2026-09-09, "a crease turns into a
// black stripe"): Sauvola compares each pixel with its neighbourhood, so a
// fold's shadow narrower than its window reads as ink and goes solid black.
// Scan now divides the page by a stroke-scale paper level first.

import { closing, normaliseBackground } from '../src/enhance.js';

/** A V-shaped fold shadow down the page at x = cx, `valley` deep at its centre. */
function withFold(img, cx, halfWidth, valley) {
  const out = { width: img.width, height: img.height, data: new Uint8ClampedArray(img.data) };
  for (let y = 0; y < img.height; y++) {
    for (let x = Math.max(0, cx - halfWidth); x <= Math.min(img.width - 1, cx + halfWidth); x++) {
      const f = valley + (1 - valley) * (Math.abs(x - cx) / (halfWidth + 1));
      const i = (y * img.width + x) * 4;
      for (let c = 0; c < 3; c++) out.data[i + c] = img.data[i + c] * f;
    }
  }
  return out;
}

/** Black fraction of a binarised image inside columns [x0, x1). */
const blackInColumns = (img, x0, x1) => {
  let black = 0;
  for (let y = 0; y < img.height; y++) {
    for (let x = x0; x < x1; x++) if (img.data[(y * img.width + x) * 4] === 0) black++;
  }
  return black / (img.height * (x1 - x0));
};

test('closing fills a dark line narrower than its window and keeps a wide dark block whole', () => {
  const w = 40, h = 30;
  const grey = new Uint8Array(w * h).fill(200);
  for (let y = 0; y < h; y++) grey[y * w + 5] = 30;                  // 1px line
  for (let y = 0; y < h; y++) for (let x = 20; x < 35; x++) grey[y * w + x] = 30; // 15px block
  const out = closing(grey, w, h, 2);
  for (let y = 0; y < h; y++) {
    assert.equal(out[y * w + 5], 200, 'the thin line should be filled in');
    assert.equal(out[y * w + 19], 200, 'paper beside the block stays paper');
    assert.equal(out[y * w + 20], 30, 'the block keeps its edge exactly');
    assert.equal(out[y * w + 34], 30, 'the block keeps its far edge exactly');
  }
});

test('closing along one axis only fills what is short along that axis', () => {
  const w = 40, h = 40;
  const grey = new Uint8Array(w * h).fill(200);
  for (let y = 0; y < h; y++) for (let x = 18; x < 22; x++) grey[y * w + x] = 50; // a long vertical band
  const acrossRows = closing(grey, w, h, 4, { vertical: false });
  const acrossCols = closing(grey, w, h, 4, { horizontal: false });
  assert.equal(acrossRows[20 * w + 20], 200, 'a horizontal window spans the band and fills it');
  assert.equal(acrossCols[20 * w + 20], 50, 'a vertical window runs along the band and keeps it');
});

test('closing does not mutate its input', () => {
  const grey = new Uint8Array([200, 10, 200, 200, 10, 200, 200, 10, 200]);
  const before = Array.from(grey);
  closing(grey, 3, 3, 1);
  assert.deepEqual(Array.from(grey), before);
});

test('Sauvola alone turns a fold shadow into a black stripe (the defect)', () => {
  const { img } = syntheticPage(400, 300, { shading: 0 });
  const folded = withFold(img, 200, 8, 0.55);
  const stripe = blackInColumns(adaptiveThreshold(folded), 196, 205);
  assert.ok(stripe > 0.25, `fixture must reproduce the stripe, got ${(stripe * 100).toFixed(0)}% black`);
});

test('scan mode keeps a fold shadow white', () => {
  const { img } = syntheticPage(400, 300, { shading: 0 });
  const folded = withFold(img, 200, 8, 0.55);
  const clean = blackInColumns(applyMode(img, 'scan'), 196, 205);
  const stripe = blackInColumns(applyMode(folded, 'scan'), 196, 205);
  assert.ok(stripe <= clean + 0.05,
    `the fold strip should read like the clean page: ${(stripe * 100).toFixed(1)}% black vs ${(clean * 100).toFixed(1)}%`);
});

test('scan mode keeps ink on both sides of a hard shadow edge, and no stripe along the edge', () => {
  const { img, strokes } = syntheticPage(400, 300, { shading: 0 });
  // The right half of the page under a hard shadow: 50% darker, sharp edge.
  for (let y = 0; y < 300; y++) {
    for (let x = 200; x < 400; x++) {
      const i = (y * 400 + x) * 4;
      for (let c = 0; c < 3; c++) img.data[i + c] *= 0.5;
    }
  }
  const out = applyMode(img, 'scan');
  let hit = 0;
  for (const p of strokes) if (out.data[p * 4] === 0) hit++;
  assert.ok(hit / strokes.size > 0.9, `strokes recovered ${(hit / strokes.size * 100).toFixed(1)}%`);
  // Columns either side of the edge, between the strokes.
  const edge = blackInColumns(out, 196, 205);
  const away = blackInColumns(out, 100, 109);
  assert.ok(edge <= away + 0.05,
    `the shadow edge should not draw a line: ${(edge * 100).toFixed(1)}% black vs ${(away * 100).toFixed(1)}% elsewhere`);
});

test('scan mode still recovers strokes on an unevenly lit page', () => {
  const { img, strokes } = syntheticPage(200, 150, { shading: 100 });
  const out = applyMode(img, 'scan');
  let hit = 0;
  let falsePositive = 0;
  for (let p = 0; p < 200 * 150; p++) {
    const isBlack = out.data[p * 4] === 0;
    if (strokes.has(p) && isBlack) hit++;
    if (!strokes.has(p) && isBlack) falsePositive++;
  }
  assert.ok(hit / strokes.size > 0.9, `recall ${(hit / strokes.size * 100).toFixed(1)}%`);
  assert.ok(falsePositive < strokes.size * 0.35, `${falsePositive} false black pixels`);
});

test('normaliseBackground lifts shadowed paper to white but keeps ink dark', () => {
  const { img, strokes } = syntheticPage(400, 300, { shading: 110 });
  const out = normaliseBackground(img);
  for (const [x, y] of [[5, 5], [394, 5], [5, 294], [394, 294], [200, 80]]) {
    assert.ok(level(out, x, y) >= 240, `paper at (${x},${y}) should be near white, got ${Math.round(level(out, x, y))}`);
  }
  let lifted = 0;
  for (const p of strokes) {
    const x = p % 400;
    const y = (p - x) / 400;
    if (level(out, x, y) > 160) lifted++;
  }
  assert.ok(lifted / strokes.size < 0.05, `${lifted} of ${strokes.size} stroke pixels washed out`);
});

test('normaliseBackground caps its gain so a dark bar wider than a stroke survives scan mode', () => {
  // Wider than the stroke-scale closing and long, so the paper level follows
  // it down; narrower than Sauvola's window, so Scan used to keep it black.
  // Without the gain cap the division would lift it to white.
  const img = blank(200, 200, [250, 250, 250]);
  fillRect(img, 65, 60, 10, 80, [20, 20, 20]);
  assert.ok(level(normaliseBackground(img), 70, 100) < 80, 'the block must stay dark after normalising');
  assert.equal(getPixel(applyMode(img, 'scan'), 70, 100)[0], 0, 'and come out black in Scan');
});

test('normaliseBackground does not mutate its input and returns grey', () => {
  const img = colourChart(30, 30);
  const before = getPixel(img, 3, 3);
  const out = normaliseBackground(img);
  assert.deepEqual(getPixel(img, 3, 3), before);
  const [r, g, b, a] = getPixel(out, 3, 3);
  assert.ok(r === g && g === b && a === 255);
});
