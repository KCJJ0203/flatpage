import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { adaptiveThreshold, applyMode } from '../src/enhance.js';

const dir = new URL('./fixtures/pages/', import.meta.url);

const load = (file) => {
  const { name, width, height, grey } = JSON.parse(readFileSync(new URL(file, dir)));
  const data = new Uint8ClampedArray(width * height * 4);
  for (let p = 0; p < grey.length; p++) {
    const i = p * 4;
    data[i] = grey[p]; data[i + 1] = grey[p]; data[i + 2] = grey[p]; data[i + 3] = 255;
  }
  return { name, image: { width, height, data } };
};

const blackFraction = (img) => {
  let black = 0;
  for (let i = 0; i < img.data.length; i += 4) if (img.data[i] === 0) black++;
  return black / (img.data.length / 4);
};

// This fixture set is captured by hand from real photographed pages (see
// tools/make-fixture.mjs and docs/findings/2026-08-19-fixture-capture-guide.md)
// and is not something a test run can conjure up. Until it exists, skip
// visibly rather than silently passing or failing the suite.
const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')) : [];

if (files.length === 0) {
  test(
    'real-page threshold regression',
    {
      skip:
        'no fixtures found in test/fixtures/pages/ — run tools/make-fixture.mjs against real ' +
        'photographed pages to produce them (see docs/findings/2026-08-19-fixture-capture-guide.md)',
    },
    () => {},
  );
} else {
  // The five cases the fixture set is meant to cover, each breaking adaptive
  // thresholding a different way, and which fixture actually covers each.
  //
  // `lined` covers two of them. It was captured expecting pen, but measuring
  // the strokes settled it: the darkest 1% sit at 141 against paper at 227,
  // with the soft granular edges of graphite. Ink would be at 30-60 with hard
  // edges. So it is the pencil case as well as the lined-paper one — recorded
  // here because "covered" should rest on a measurement, not on a guess.
  //
  // `slides` carries a strong diagonal shadow, so it covers that case in
  // passing; a photo shot specifically for shadow would still be better.
  //
  // Whatever is present gets asserted on below; whatever is genuinely absent is
  // named in a skip rather than quietly tolerated, so a partial set reads as
  // partial instead of passing for complete.
  const COVERAGE = {
    slides: 'slides',
    lined: 'lined',
    pencil: 'lined',
    shadow: 'slides',
    crease: null,
  };
  const have = files.map((f) => f.replace(/\.json$/, ''));
  const missing = Object.entries(COVERAGE)
    .filter(([, fixture]) => !fixture || !have.includes(fixture))
    .map(([kase]) => kase);

  test('the fixture set covers all five cases', {
    skip: missing.length > 0
      ? `covered: ${have.join(', ')} — still missing: ${missing.join(', ')} ` +
        '(photograph them and run tools/fixture-builder.html)'
      : false,
  }, () => {
    assert.deepEqual(missing, []);
  });

  for (const file of files) {
    test(`${file}: ink coverage stays in a page-like range`, () => {
      const { image } = load(file);
      const fraction = blackFraction(adaptiveThreshold(image));
      // Below 0.5% the page has been washed out; above 35% it has gone muddy.
      assert.ok(fraction > 0.005,
        `${file} produced almost no ink (${(fraction * 100).toFixed(2)}%) — text was lost`);
      assert.ok(fraction < 0.35,
        `${file} produced ${(fraction * 100).toFixed(1)}% black — the page has gone muddy`);
    });

    // Scan mode divides the page by its paper level before Sauvola, to stop
    // folds and shadow edges turning black. That must not cost real ink: on a
    // real page it should keep nearly everything Sauvola alone found.
    test(`${file}: scan mode keeps the ink Sauvola alone finds`, () => {
      const { image } = load(file);
      const plain = adaptiveThreshold(image);
      const scan = applyMode(image, 'scan');
      let ink = 0;
      let kept = 0;
      for (let i = 0; i < plain.data.length; i += 4) {
        if (plain.data[i] === 0) { ink++; if (scan.data[i] === 0) kept++; }
      }
      assert.ok(kept / ink > 0.9,
        `${file}: scan mode kept only ${(kept / ink * 100).toFixed(1)}% of the ink`);
      const fraction = blackFraction(scan);
      assert.ok(fraction > 0.005 && fraction < 0.35,
        `${file}: scan mode produced ${(fraction * 100).toFixed(2)}% black`);
    });

    test(`${file}: the page margins stay white`, () => {
      const { image } = load(file);
      const out = adaptiveThreshold(image);
      const { width, height } = out;
      let edgeBlack = 0;
      let edgeTotal = 0;
      const band = Math.max(2, Math.round(Math.min(width, height) * 0.02));
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const onEdge = x < band || y < band || x >= width - band || y >= height - band;
          if (!onEdge) continue;
          edgeTotal++;
          if (out.data[(y * width + x) * 4] === 0) edgeBlack++;
        }
      }
      assert.ok(edgeBlack / edgeTotal < 0.15,
        `${file} blackened ${(edgeBlack / edgeTotal * 100).toFixed(1)}% of the margin`);
    });
  }
}
