/**
 * Side-by-side comparison harness: Flatpage's real pipeline against reference
 * scans of the same photographs.
 *
 * For every image it runs exactly what the app runs: detect on a 400px-wide
 * copy, scale the quad up (or fall back to the default 8% inset quad), warp at
 * outputSizeFor(quad), then applyMode in both 'colour' and 'scan'. It writes the
 * photo with the quad drawn on it, the warped page and both modes, a few
 * numbers per image, and a compare.html that shows one row per photo next to
 * the reference scan when one exists.
 *
 * It measures; it does not assert, and it changes nothing in src/.
 *
 * Inputs (all optional):
 *   <root>/raw/<name>.jpg|jpeg|png         photographs
 *   <root>/camscanner/<name>.jpg|png|pdf   a reference scan of the same photo
 * plus the repo's own fixtures (test/fixtures/pages) and synthetic hard cases
 * built from them in memory.
 *
 * Output goes to <root>/out and is refused if it would land inside this repo:
 * real photographs of real documents must never sit next to a public repo.
 *
 * <root> defaults to ~/OneDrive/flatpage-compare, or $FLATPAGE_COMPARE_DIR.
 *
 * Decoding and JPEG encoding shell out to ffmpeg (a system tool, not an npm
 * dependency). Without ffmpeg the fixtures and synthetic cases still run and
 * everything is written as PNG; only photographs are skipped.
 *
 * Run: node tools/compare.mjs [--root <dir>] [--no-synthetic] [--no-fixtures]
 */
import { spawnSync } from 'node:child_process';
import {
  readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, relative, isAbsolute, extname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

import { detectPageQuad, explainPageQuad } from '../src/detect.js';
import { warpQuadToRect } from '../src/warp.js';
import { applyMode } from '../src/enhance.js';
import { outputSizeFor, solveHomography, applyHomography } from '../src/geometry.js';
import { defaultQuad } from '../src/ui/corners.js';
import { insideQuad } from '../test/helpers/pixels.js';

const REPO = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DETECT_WIDTH = 400; // src/app.js:53

// --- arguments and the repo guard -----------------------------------------

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const ROOT = resolve(option('--root') ?? process.env.FLATPAGE_COMPARE_DIR
  ?? join(homedir(), 'OneDrive', 'flatpage-compare'));
const OUT = join(ROOT, 'out');

const insideRepo = (p) => {
  const rel = relative(REPO, resolve(p));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};
if (insideRepo(ROOT) || insideRepo(OUT)) {
  console.error(`refusing to write inside the repo (${OUT}); pass --root somewhere else`);
  process.exit(1);
}
for (const d of [ROOT, join(ROOT, 'raw'), join(ROOT, 'camscanner'), OUT, join(OUT, 'img')]) {
  mkdirSync(d, { recursive: true });
}

// --- image I/O -------------------------------------------------------------

const HAVE_FFMPEG = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;

/** EXIF orientation (1-8) of a JPEG buffer, 1 when absent. */
function exifOrientation(buf) {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return 1;
  let p = 2;
  while (p + 4 < buf.length && buf[p] === 0xff) {
    const marker = buf[p + 1];
    const len = buf.readUInt16BE(p + 2);
    if (marker === 0xe1 && buf.toString('latin1', p + 4, p + 10) === 'Exif\0\0') {
      const t = p + 10;
      const le = buf.toString('latin1', t, t + 2) === 'II';
      const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
      const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
      const ifd = t + u32(t + 4);
      const n = u16(ifd);
      for (let i = 0; i < n; i++) {
        const e = ifd + 2 + i * 12;
        if (u16(e) === 0x0112) return u16(e + 8) || 1;
      }
      return 1;
    }
    if (marker === 0xda) break;
    p += 2 + len;
  }
  return 1;
}

/** Apply an EXIF orientation, as a browser's <img> does by default. */
function orient(img, o) {
  if (o === 1) return img;
  const { width: w, height: h, data } = img;
  const swap = o >= 5;
  const W = swap ? h : w;
  const H = swap ? w : h;
  const out = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let sx, sy;
      switch (o) {
        case 2: sx = w - 1 - x; sy = y; break;
        case 3: sx = w - 1 - x; sy = h - 1 - y; break;
        case 4: sx = x; sy = h - 1 - y; break;
        case 5: sx = y; sy = x; break;
        case 6: sx = y; sy = h - 1 - x; break;
        case 7: sx = w - 1 - y; sy = h - 1 - x; break;
        case 8: sx = w - 1 - y; sy = x; break;
        default: sx = x; sy = y;
      }
      const s = (sy * w + sx) * 4;
      const d = (y * W + x) * 4;
      out[d] = data[s]; out[d + 1] = data[s + 1]; out[d + 2] = data[s + 2]; out[d + 3] = 255;
    }
  }
  return { width: W, height: H, data: out };
}

/** Decode any image ffmpeg understands into RGBA pixels, EXIF-oriented. */
function decodeImage(file) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-noautorotate', '-i', file, '-frames:v', '1',
    '-pix_fmt', 'rgba', '-c:v', 'pam', '-f', 'image2pipe', 'pipe:1'],
  { maxBuffer: 1 << 30, windowsHide: true });
  if (r.status !== 0) throw new Error(`ffmpeg could not decode ${file}: ${r.stderr}`);
  const buf = r.stdout;
  const end = buf.indexOf('ENDHDR\n');
  const header = buf.toString('latin1', 0, end);
  const width = Number(/WIDTH (\d+)/.exec(header)[1]);
  const height = Number(/HEIGHT (\d+)/.exec(header)[1]);
  const start = end + 7;
  const data = new Uint8ClampedArray(buf.buffer, buf.byteOffset + start, width * height * 4);
  const img = { width, height, data: new Uint8ClampedArray(data) };
  const raw = readFileSync(file);
  return orient(img, exifOrientation(raw));
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** Minimal PNG writer (RGB, or grey when every pixel is grey). */
function encodePng(img) {
  const { width, height, data } = img;
  let grey = true;
  for (let i = 0; i < data.length && grey; i += 4) {
    if (data[i] !== data[i + 1] || data[i] !== data[i + 2]) grey = false;
  }
  const bpp = grey ? 1 : 3;
  const raw = Buffer.alloc((width * bpp + 1) * height);
  for (let y = 0, o = 0; y < height; y++) {
    raw[o++] = 0;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (grey) raw[o++] = data[i];
      else { raw[o++] = data[i]; raw[o++] = data[i + 1]; raw[o++] = data[i + 2]; }
    }
  }
  const chunk = (type, body) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(body.length);
    const tb = Buffer.concat([Buffer.from(type, 'latin1'), body]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(tb));
    return Buffer.concat([len, tb, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = grey ? 0 : 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Write an image; JPEG via ffmpeg for photographic output, PNG otherwise. Returns the file name. */
function writeImage(img, stem, { jpeg = false } = {}) {
  if (jpeg && HAVE_FFMPEG) {
    const name = `${stem}.jpg`;
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba',
      '-s', `${img.width}x${img.height}`, '-i', 'pipe:0', '-frames:v', '1', '-q:v', '3',
      join(OUT, 'img', name)], { input: Buffer.from(img.data.buffer, img.data.byteOffset, img.data.length), maxBuffer: 1 << 28, windowsHide: true });
    if (r.status === 0) return `img/${name}`;
  }
  const name = `${stem}.png`;
  writeFileSync(join(OUT, 'img', name), encodePng(img));
  return `img/${name}`;
}

// --- pixel helpers -----------------------------------------------------------

/** Box-average downscale to a target width, standing in for canvas drawImage. */
function downscaleToWidth(img, targetWidth) {
  const scale = Math.min(1, targetWidth / img.width);
  const ow = Math.max(1, Math.round(img.width * scale));
  const oh = Math.max(1, Math.round(img.height * scale));
  if (scale === 1) return img;
  const out = new Uint8ClampedArray(ow * oh * 4);
  const bx = img.width / ow;
  const by = img.height / oh;
  for (let y = 0; y < oh; y++) {
    const sy0 = Math.floor(y * by);
    const sy1 = Math.min(img.height, Math.ceil((y + 1) * by));
    for (let x = 0; x < ow; x++) {
      const sx0 = Math.floor(x * bx);
      const sx1 = Math.min(img.width, Math.ceil((x + 1) * bx));
      let r = 0, g = 0, b = 0, n = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        for (let sx = sx0; sx < sx1; sx++) {
          const i = (sy * img.width + sx) * 4;
          r += img.data[i]; g += img.data[i + 1]; b += img.data[i + 2]; n++;
        }
      }
      const o = (y * ow + x) * 4;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = 255;
    }
  }
  return { width: ow, height: oh, data: out };
}

const downscaleLong = (img, longEdge) =>
  downscaleToWidth(img, Math.round(img.width * Math.min(1, longEdge / Math.max(img.width, img.height))));

const lumaAt = (d, i) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];

const cloneImg = (img) => ({ width: img.width, height: img.height, data: new Uint8ClampedArray(img.data) });

/** Draw a closed quad with a square brush. */
function drawQuad(img, quad, colour, thickness, dashed = false) {
  const plot = (x, y) => {
    for (let dy = -thickness; dy <= thickness; dy++) {
      for (let dx = -thickness; dx <= thickness; dx++) {
        const px = Math.round(x + dx), py = Math.round(y + dy);
        if (px < 0 || py < 0 || px >= img.width || py >= img.height) continue;
        const i = (py * img.width + px) * 4;
        img.data[i] = colour[0]; img.data[i + 1] = colour[1]; img.data[i + 2] = colour[2];
      }
    }
  };
  for (let k = 0; k < 4; k++) {
    const a = quad[k], b = quad[(k + 1) % 4];
    const steps = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y));
    for (let s = 0; s <= steps; s++) {
      if (dashed && Math.floor(s / 10) % 2) continue;
      plot(a.x + (b.x - a.x) * s / steps, a.y + (b.y - a.y) * s / steps);
    }
    // corner dot
    for (let r = 0; r < thickness * 3; r++) plot(a.x, a.y);
  }
}

// --- metrics -------------------------------------------------------------------

/**
 * Background uniformity of an enhanced page. The page is cut into tiles; in
 * each tile the 90th-percentile luma is taken as the paper level (ink covers
 * too little of a tile to move it). The spread of those levels is the shadow
 * residue: a flat, well-corrected page reads near 0.
 */
function paperUniformity(img) {
  const { width, height, data } = img;
  const cols = 6;
  const rows = Math.max(4, Math.round(cols * height / width));
  const levels = [];
  for (let ty = 0; ty < rows; ty++) {
    for (let tx = 0; tx < cols; tx++) {
      const x0 = Math.floor(tx * width / cols), x1 = Math.floor((tx + 1) * width / cols);
      const y0 = Math.floor(ty * height / rows), y1 = Math.floor((ty + 1) * height / rows);
      const hist = new Uint32Array(256);
      let n = 0;
      for (let y = y0; y < y1; y += 2) {
        for (let x = x0; x < x1; x += 2) { hist[Math.round(lumaAt(data, (y * width + x) * 4))]++; n++; }
      }
      let seen = 0, p90 = 255;
      for (let v = 0; v < 256; v++) { seen += hist[v]; if (seen >= n * 0.9) { p90 = v; break; } }
      levels.push(p90);
    }
  }
  const mean = levels.reduce((a, b) => a + b, 0) / levels.length;
  const sd = Math.sqrt(levels.reduce((a, b) => a + (b - mean) ** 2, 0) / levels.length);
  return { spread: Math.max(...levels) - Math.min(...levels), sd: +sd.toFixed(1), min: Math.min(...levels), max: Math.max(...levels) };
}

/** Black fraction of a binarised page, overall and in its worst tile. */
function inkStats(img) {
  const { width, height, data } = img;
  const cols = 6;
  const rows = Math.max(4, Math.round(cols * height / width));
  let black = 0;
  const tiles = new Float64Array(cols * rows);
  const counts = new Float64Array(cols * rows);
  for (let y = 0; y < height; y++) {
    const ty = Math.min(rows - 1, Math.floor(y * rows / height));
    for (let x = 0; x < width; x++) {
      const tx = Math.min(cols - 1, Math.floor(x * cols / width));
      const isBlack = data[(y * width + x) * 4] === 0;
      if (isBlack) { black++; tiles[ty * cols + tx]++; }
      counts[ty * cols + tx]++;
    }
  }
  let worst = 0;
  for (let t = 0; t < tiles.length; t++) worst = Math.max(worst, tiles[t] / counts[t]);
  return { black: black / (width * height), worstTile: worst };
}

/**
 * The most-black narrow band of a binarised page, across columns and across
 * rows. A fold or a hard shadow edge that turned into a stripe shows up here
 * even when it is too thin to move a whole tile.
 */
function worstBand(img) {
  const { width, height, data } = img;
  const bw = Math.max(3, Math.round(width / 80));
  const bh = Math.max(3, Math.round(height / 80));
  const col = new Float64Array(width);
  const row = new Float64Array(height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4] === 0) { col[x]++; row[y]++; }
    }
  }
  const worst = (arr, band, len) => {
    let best = 0, run = 0;
    for (let i = 0; i < arr.length; i++) {
      run += arr[i];
      if (i >= band) run -= arr[i - band];
      if (i >= band - 1) best = Math.max(best, run / (band * len));
    }
    return best;
  };
  return { col: +worst(col, bw, height).toFixed(3), row: +worst(row, bh, width).toFixed(3) };
}

/** Fraction of pixels that differ between two binarised pages of equal size. */
function binaryMismatch(a, b) {
  let diff = 0;
  for (let i = 0; i < a.data.length; i += 4) if (a.data[i] !== b.data[i]) diff++;
  return diff / (a.width * a.height);
}

/**
 * Why detection decided what it did, straight from detect.js's own
 * explainPageQuad: one entry per attempt (plain, then lighting divided out),
 * with the reason it failed or the per-side edge support when it passed.
 */
function explainDetection(small) {
  const { attempts } = explainPageQuad(small);
  return {
    attempts,
    fails: attempts.filter((a) => a.reason).map((a) => `${a.lighting}: ${a.reason}`),
  };
}

const cornerError = (quad, truth, w, h) => {
  const diag = Math.hypot(w, h);
  return Math.max(...quad.map((p, i) => Math.hypot(p.x - truth[i].x, p.y - truth[i].y))) / diag;
};

const roundQuad = (q) => q.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) }));

// --- the pipeline, as src/app.js runs it ----------------------------------------

function runPipeline(name, photo, { truth = null, cleanPage = null } = {}) {
  const t0 = performance.now();
  // app.js:65 imageToPixels(bitmap, DETECT_WIDTH) scales by WIDTH, not long edge.
  const small = downscaleToWidth(photo, DETECT_WIDTH);
  const found = detectPageQuad(small);
  const detectMs = performance.now() - t0;
  const scale = photo.width / small.width;
  const fellBack = !found;
  const quad = found ? found.map((p) => ({ x: p.x * scale, y: p.y * scale }))
    : defaultQuad(photo.width, photo.height);
  const why = explainDetection(small);

  const size = outputSizeFor(quad);
  const warped = warpQuadToRect(photo, quad, size.width, size.height);
  const colour = applyMode(warped, 'colour');
  const scan = applyMode(warped, 'scan');

  const metrics = {
    name,
    photo: `${photo.width}x${photo.height}`,
    detect: fellBack ? 'fallback (null -> default 8% inset)' : 'found',
    detectMs: Math.round(detectMs),
    quad: roundQuad(quad),
    why,
    output: `${size.width}x${size.height}`,
    colourPaper: paperUniformity(colour),
    warpedPaper: paperUniformity(warped),
    scan: { ...inkStats(scan), band: worstBand(scan) },
  };

  if (truth) {
    metrics.cornerError = +(cornerError(quad, truth, photo.width, photo.height) * 100).toFixed(2);
    // Enhancement on the TRUE quad, so shadow handling is judged apart from detection.
    const ts = outputSizeFor(truth);
    const tw = warpQuadToRect(photo, truth, ts.width, ts.height);
    const tScan = applyMode(tw, 'scan');
    const tColour = applyMode(tw, 'colour');
    const ref = warpQuadToRect(cleanPage, [
      { x: 0, y: 0 }, { x: cleanPage.width, y: 0 },
      { x: cleanPage.width, y: cleanPage.height }, { x: 0, y: cleanPage.height },
    ], ts.width, ts.height);
    const refScan = applyMode(ref, 'scan');
    const tstem = `${name.replace(/[^\w.-]+/g, '_')}.truequad`;
    metrics.truthWarp = {
      colourPaper: paperUniformity(tColour),
      scan: { ...inkStats(tScan), band: worstBand(tScan) },
      refScan: { ...inkStats(refScan), band: worstBand(refScan) },
      files: { colour: writeImage(tColour, `${tstem}.colour`, { jpeg: true }), scan: writeImage(tScan, `${tstem}.scan`) },
      scanMismatchVsClean: +(binaryMismatch(tScan, refScan) * 100).toFixed(2),
    };
  }

  // Images: photo (downscaled) with the quad, warped, colour, scan.
  const preview = cloneImg(downscaleLong(photo, 900));
  const ps = preview.width / photo.width;
  const th = Math.max(1, Math.round(preview.width / 300));
  if (truth) drawQuad(preview, truth.map((p) => ({ x: p.x * ps, y: p.y * ps })), [0, 200, 0], th, true);
  drawQuad(preview, quad.map((p) => ({ x: p.x * ps, y: p.y * ps })),
    fellBack ? [255, 140, 0] : [230, 0, 0], th);
  const stem = name.replace(/[^\w.-]+/g, '_');
  metrics.files = {
    raw: writeImage(preview, `${stem}.raw-quad`, { jpeg: true }),
    warped: writeImage(warped, `${stem}.warped`, { jpeg: true }),
    colour: writeImage(colour, `${stem}.colour`, { jpeg: true }),
    scan: writeImage(scan, `${stem}.scan`),
  };
  return metrics;
}

// --- inputs -------------------------------------------------------------------

function loadFixture(file) {
  const { name, width, height, grey } = JSON.parse(readFileSync(file, 'utf8'));
  const data = new Uint8ClampedArray(width * height * 4);
  for (let p = 0; p < grey.length; p++) {
    const i = p * 4;
    data[i] = data[i + 1] = data[i + 2] = grey[p]; data[i + 3] = 255;
  }
  return { name, image: { width, height, data } };
}

/** Deterministic hash noise in [-1, 1]. */
const hash = (x, y) => {
  let h = (x * 374761393 + y * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (((h ^ (h >>> 16)) >>> 0) / 4294967295) * 2 - 1;
};
const smooth = (e0, e1, v) => { const t = Math.max(0, Math.min(1, (v - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };

const BACKGROUNDS = {
  // Mid-dark wooden desk: the scene detect.js was designed for. The control.
  desk: (x, y) => {
    const v = 95 + 10 * Math.sin(x * 0.02 + Math.sin(y * 0.01) * 3) + 4 * hash(x, y);
    return [v * 1.15, v, v * 0.8];
  },
  // Busy patterned cloth / clutter: large bright and dark patches, some as bright as paper.
  busy: (x, y) => {
    const cx = Math.floor(x / 46), cy = Math.floor(y / 46);
    const check = (cx + cy) % 2 ? 235 : 60;
    const stripe = 40 * Math.sin((x + y) * 0.09);
    const v = Math.max(0, Math.min(255, check + stripe + 8 * hash(x, y)));
    return (cx * 7 + cy * 3) % 5 === 0 ? [v, v * 0.55, v * 0.4] : [v, v, v * 0.95];
  },
  // Light grey / white desk: barely darker than the paper.
  white: (x, y) => {
    const v = 200 + 6 * Math.sin(x * 0.013) + 4 * hash(x, y);
    return [v, v, v];
  },
};

/**
 * Composite a flat page into `quad` on a background, with optional shadow and
 * fold. Returns the photo and the exact quad that was used.
 */
function composite(page, { bg = 'desk', quad, W = 750, H = 1000, shadow = null, fold = null, paperTint = 1 }) {
  const out = new Uint8ClampedArray(W * H * 4);
  const pageRect = [{ x: 0, y: 0 }, { x: page.width, y: 0 }, { x: page.width, y: page.height }, { x: 0, y: page.height }];
  const toPage = solveHomography(quad, pageRect);
  const background = BACKGROUNDS[bg];
  const sample = (sx, sy) => {
    const x0 = Math.max(0, Math.min(page.width - 1, Math.floor(sx)));
    const y0 = Math.max(0, Math.min(page.height - 1, Math.floor(sy)));
    const x1 = Math.min(page.width - 1, x0 + 1), y1 = Math.min(page.height - 1, y0 + 1);
    const fx = Math.max(0, Math.min(1, sx - x0)), fy = Math.max(0, Math.min(1, sy - y0));
    const g = (x, y) => page.data[(y * page.width + x) * 4];
    return g(x0, y0) * (1 - fx) * (1 - fy) + g(x1, y0) * fx * (1 - fy) + g(x0, y1) * (1 - fx) * fy + g(x1, y1) * fx * fy;
  };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let rgb;
      if (insideQuad(quad, x + 0.5, y + 0.5)) {
        const p = applyHomography(toPage, x + 0.5, y + 0.5);
        let v = sample(p.x - 0.5, p.y - 0.5) * paperTint;
        if (fold) {
          const d = Math.abs(p.x - page.width * 0.5);
          if (d <= fold.halfWidth) v *= fold.valley + (1 - fold.valley) * (d / (fold.halfWidth + 1));
        }
        v += 3 * hash(x + 11, y + 7);
        rgb = [v, v, v * 0.97];
      } else {
        rgb = background(x, y);
      }
      let m = 1;
      if (shadow) m = shadow(x, y, W, H);
      const o = (y * W + x) * 4;
      out[o] = rgb[0] * m; out[o + 1] = rgb[1] * m; out[o + 2] = rgb[2] * m; out[o + 3] = 255;
    }
  }
  return { width: W, height: H, data: out };
}

/** A soft-edged diagonal shadow over the lower-left half of the frame (and page). */
const diagonalShadow = (depth) => (x, y, W, H) => {
  const across = (y / H) - (x / W); // 0 on the TR-BL diagonal, >0 towards bottom-left
  return 1 - depth * smooth(-0.12, 0.12, across);
};

function syntheticCases(fixtures) {
  const cases = [];
  const W = 750, H = 1000;
  const mild = [{ x: 150, y: 140 }, { x: 610, y: 175 }, { x: 640, y: 880 }, { x: 110, y: 850 }];
  // steep: strong keystone plus ~30 degrees of rotation about the centre
  const rot = (q, deg) => {
    const a = deg * Math.PI / 180, cx = W / 2, cy = H / 2;
    return q.map((p) => ({ x: cx + (p.x - cx) * Math.cos(a) - (p.y - cy) * Math.sin(a), y: cy + (p.x - cx) * Math.sin(a) + (p.y - cy) * Math.cos(a) }));
  };
  const keystone = [{ x: 250, y: 220 }, { x: 500, y: 220 }, { x: 650, y: 820 }, { x: 100, y: 820 }];
  for (const { name, image } of fixtures) {
    const variants = [
      ['desk (control)', { bg: 'desk', quad: mild }],
      ['busy background', { bg: 'busy', quad: mild }],
      ['near-white background', { bg: 'white', quad: mild }],
      ['soft diagonal shadow (45%)', { bg: 'desk', quad: mild, shadow: diagonalShadow(0.45) }],
      ['fold shadow 30% (crease)', { bg: 'desk', quad: mild, fold: { valley: 0.7, halfWidth: 3 } }],
      ['fold shadow 45% (crease)', { bg: 'desk', quad: mild, fold: { valley: 0.55, halfWidth: 3 } }],
      ['steep angle + 30deg rotation', { bg: 'desk', quad: rot(keystone, 30) }],
    ];
    for (const [label, opts] of variants) {
      const photo = composite(image, { ...opts, W, H });
      cases.push({ name: `synthetic ${name} - ${label}`, photo, truth: opts.quad, cleanPage: image });
    }
  }
  return cases;
}

// --- run ------------------------------------------------------------------------

const results = [];
const log = (m) => {
  const det = m.detect === 'found' ? `found${m.cornerError !== undefined ? ` (corner err ${m.cornerError}% of diag)` : ''}` : 'FALLBACK';
  console.log(`${m.name}\n  detect: ${det}${m.why.fails.length ? `  [${m.why.fails.join('; ')}]` : ''}`
    + `\n  colour paper spread ${m.colourPaper.spread} (warped ${m.warpedPaper.spread})`
    + `  scan black ${(m.scan.black * 100).toFixed(1)}%, worst tile ${(m.scan.worstTile * 100).toFixed(0)}%`
    + (m.truthWarp ? `\n  on true quad: colour spread ${m.truthWarp.colourPaper.spread}, scan black ${(m.truthWarp.scan.black * 100).toFixed(1)}% vs clean ${(m.truthWarp.refScan.black * 100).toFixed(1)}%, mismatch ${m.truthWarp.scanMismatchVsClean}%, worst tile ${(m.truthWarp.scan.worstTile * 100).toFixed(0)}% vs ${(m.truthWarp.refScan.worstTile * 100).toFixed(0)}%, worst col band ${(m.truthWarp.scan.band.col * 100).toFixed(0)}% vs ${(m.truthWarp.refScan.band.col * 100).toFixed(0)}%` : ''));
};

const fixtureDir = join(REPO, 'test', 'fixtures', 'pages');
const fixtures = existsSync(fixtureDir)
  ? readdirSync(fixtureDir).filter((f) => f.endsWith('.json')).map((f) => loadFixture(join(fixtureDir, f)))
  : [];

// 1. KC's photographs
const rawDir = join(ROOT, 'raw');
const camDir = join(ROOT, 'camscanner');
const photos = readdirSync(rawDir).filter((f) => /\.(jpe?g|png|webp)$/i.test(f));
if (photos.length && !HAVE_FFMPEG) console.warn('ffmpeg not found: skipping photographs');
for (const f of HAVE_FFMPEG ? photos : []) {
  const stem = basename(f, extname(f));
  try {
    const m = runPipeline(stem, decodeImage(join(rawDir, f)));
    m.kind = 'photo';
    const ref = existsSync(camDir) && readdirSync(camDir).find((c) => basename(c, extname(c)).toLowerCase() === stem.toLowerCase());
    if (ref) {
      m.camscanner = `../camscanner/${ref}`;
      if (!/\.pdf$/i.test(ref)) {
        try {
          const cs = decodeImage(join(camDir, ref));
          m.camscannerPaper = paperUniformity(cs);
          let dark = 0;
          for (let i = 0; i < cs.data.length; i += 4) if (lumaAt(cs.data, i) < 128) dark++;
          m.camscannerDark = dark / (cs.width * cs.height);
        } catch { /* show it anyway */ }
      }
    }
    results.push(m); log(m);
  } catch (err) {
    console.error(`${f}: ${err.message}`);
  }
}

// 2. the repo's fixtures as they are (already-flattened crops, no desk)
if (!flag('--no-fixtures')) {
  for (const { name, image } of fixtures) {
    const m = runPipeline(`fixture ${name}`, image);
    m.kind = 'fixture';
    results.push(m); log(m);
  }
}

// 3. synthetic hard cases
if (!flag('--no-synthetic')) {
  for (const c of syntheticCases(fixtures)) {
    const m = runPipeline(c.name, c.photo, { truth: c.truth, cleanPage: c.cleanPage });
    m.kind = 'synthetic';
    results.push(m); log(m);
  }
}

writeFileSync(join(OUT, 'results.json'), JSON.stringify(results, null, 2));

// --- compare.html -----------------------------------------------------------------

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const pct = (v) => `${(v * 100).toFixed(1)}%`;
const verdictDetect = (m) => {
  if (m.detect !== 'found') return ['bad', 'FALLBACK to default quad'];
  if (m.cornerError === undefined) return ['', 'found (no ground truth)'];
  return m.cornerError <= 2 ? ['ok', `found, corner err ${m.cornerError}%`] : ['bad', `WRONG quad, corner err ${m.cornerError}%`];
};
const img = (src, alt) => `<a href="${esc(src)}" target="_blank"><img loading="lazy" src="${esc(src)}" alt="${esc(alt)}"></a>`;

const row = (m) => {
  const [cls, det] = verdictDetect(m);
  const cam = m.camscanner
    ? (/\.pdf$/i.test(m.camscanner)
      ? `<object data="${esc(m.camscanner)}" type="application/pdf"><a href="${esc(m.camscanner)}">open PDF</a></object>`
      : img(m.camscanner, 'CamScanner'))
      + (m.camscannerPaper ? `<div class="m">paper spread ${m.camscannerPaper.spread} - dark ${pct(m.camscannerDark)}</div>` : '')
    : `<div class="wait">${m.kind === 'photo' ? "waiting for KC's photo<br><code>camscanner/" + esc(m.name) + '.jpg|pdf</code>' : 'n/a (no reference for this case)'}</div>`;
  const tw = m.truthWarp
    ? `<div class="m">on the TRUE quad: colour spread ${m.truthWarp.colourPaper.spread}; scan black ${pct(m.truthWarp.scan.black)} (clean page ${pct(m.truthWarp.refScan.black)}), worst tile ${pct(m.truthWarp.scan.worstTile)} (clean ${pct(m.truthWarp.refScan.worstTile)}), ${m.truthWarp.scanMismatchVsClean}% pixels differ from clean; worst column band ${pct(m.truthWarp.scan.band.col)} (clean ${pct(m.truthWarp.refScan.band.col)}). See <a href="${esc(m.truthWarp.files.colour)}" target="_blank">colour</a> / <a href="${esc(m.truthWarp.files.scan)}" target="_blank">scan</a> on the true quad.</div>`
    : '';
  return `<tr><th colspan="5" class="name">${esc(m.name)} <span class="dim">${esc(m.photo)} -> ${esc(m.output)}</span></th></tr>
<tr>
<td>${img(m.files.raw, 'raw + quad')}<div class="m ${cls}">${esc(det)}</div>
<div class="m">${m.why.attempts.map((a) => esc(`${a.lighting}: ${a.reason ?? `passed, edge support ${a.support.map((v) => v.toFixed(2)).join('/')}`}`)).join('<br>')}</div>
<div class="m dim">quad ${esc(m.quad.map((p) => `(${p.x},${p.y})`).join(' '))}</div></td>
<td>${img(m.files.warped, 'warped')}<div class="m">paper spread before enhance ${m.warpedPaper.spread}</div></td>
<td>${img(m.files.colour, 'colour')}<div class="m">paper spread ${m.colourPaper.spread} (sd ${m.colourPaper.sd}, ${m.colourPaper.min}-${m.colourPaper.max})</div></td>
<td>${img(m.files.scan, 'scan')}<div class="m">black ${pct(m.scan.black)}, worst tile ${pct(m.scan.worstTile)}, worst column/row band ${pct(m.scan.band.col)}/${pct(m.scan.band.row)}</div>${tw}</td>
<td>${cam}</td>
</tr>`;
};

const groups = [['photo', "KC's photos"], ['fixture', 'Repo fixtures (already-flat crops)'], ['synthetic', 'Synthetic hard cases (built from the fixtures)']];
const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Flatpage vs reference - comparison</title>
<style>
body{font:14px/1.4 system-ui,sans-serif;margin:16px;background:#f4f4f2;color:#222}
table{border-collapse:collapse;width:100%;table-layout:fixed}
td,th{border:1px solid #ccc;padding:6px;vertical-align:top;background:#fff}
thead th{position:sticky;top:0;background:#333;color:#fff;z-index:1}
th.name{text-align:left;background:#e8e8e4}
img{max-width:100%;max-height:420px;display:block;margin:auto}
object{width:100%;height:420px}
.m{font-size:12px;margin-top:4px}.dim{color:#777;font-weight:normal}
.ok{color:#080;font-weight:600}.bad{color:#c00;font-weight:600}
.wait{color:#888;text-align:center;padding:40px 4px;border:2px dashed #ccc}
h2{margin-top:28px}
</style></head><body>
<h1>Flatpage pipeline comparison</h1>
<p>Generated ${esc(new Date().toISOString())} by <code>tools/compare.mjs</code>. Red quad = detected, orange = detection returned null and the app's default 8% inset was used, dashed green = ground truth (synthetic only).
"Paper spread" = max minus min of the per-tile 90th-percentile luma across the page (0 = perfectly even background; shadow residue shows up here). "Worst tile" = the most-black tile in Scan mode (a shadow or fold turned black shows up here).</p>
<table><thead><tr><th>Photo + quad</th><th>Warped (no enhance)</th><th>Flatpage Colour</th><th>Flatpage Scan</th><th>CamScanner (same photo)</th></tr></thead>
${groups.map(([kind, title]) => {
  const rows = results.filter((m) => m.kind === kind);
  return `<tbody><tr><th colspan="5"><h2>${esc(title)}</h2>${rows.length ? '' : `<div class="wait">none yet - drop photos in <code>raw/</code> and re-run <code>node tools/compare.mjs</code></div>`}</th></tr>${rows.map(row).join('\n')}</tbody>`;
}).join('\n')}
</table></body></html>`;
writeFileSync(join(OUT, 'compare.html'), html);
console.log(`\nwrote ${join(OUT, 'compare.html')}  (${results.length} rows)`);
