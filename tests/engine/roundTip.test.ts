import { expect, it } from 'vitest';
import { BatchedPaintOp } from '../../src/brush/batchedPaintOp';
import { dabBounds, dabCoverage, dabRegions, type Dab } from '../../src/brush/engine';
import { PaintOp } from '../../src/brush/paintOps';
import { roundTip, roundTipHitsRect, roundTipScreenAxes } from '../../src/brush/roundTip';
import { TiledRaster } from '../../src/image-engine/tiledRaster';
import { ViewTransform } from '../../src/rendering/viewport';
import { defaultBrush } from '../../src/tools/toolTypes';

// Independent values from PhotoCraft 7c12f64 at three hardness checkpoints.
function expected(distance: number, radius: number, coreScale: number, widthScale: number): number {
  const edge = Math.max(0.25, Math.min(1.2, radius * 0.3));
  const core = Math.max(0, Math.min(radius * coreScale, radius - edge));
  const width = Math.max(edge, radius * widthScale);
  if (distance >= core + width * 2.6 + 0.5) return 0;
  const offset = Math.max(0, distance - core) / width;
  return Math.max(0, 1 - offset ** 2 / 64) ** 64;
}

const dab = (x: number, y: number, radius = 24): Dab => ({
  x, y, radius, roundness: 1, angle: 0, flow: 1, opacity: 1, pressure: 1,
});

it.each([[0, 0, 0.664], [0.5, 0.63, 0.29], [1, 1, 0]])('matches fixed soft circle samples at hardness %s', (hardness, core, width) => {
  const d = dab(80.5, 80.5);
  const brush = { ...defaultBrush(), hardness };
  const profile = roundTip(d.radius, d.roundness, d.angle, hardness);
  const r = { x: 80, y: 80, w: 52, h: 1 };
  const values = dabCoverage(d, r, brush, null, undefined, profile);
  for (let x = 0; x < r.w; x++) expect(values[x]).toBeCloseTo(expected(x, 24, core, width), 6);
  const raster = new TiledRaster(4, 8);
  const paint = new PaintOp({ target: { raster, x: 0, y: 0, channels: 4 }, original: raster.clone(),
    selection: null, canvas: r, lockAlpha: false }, { r: 0, g: 0, b: 0 }, 'normal', false, { r: 1, g: 1, b: 1 });
  paint.apply(d, values, r);
  const result = raster.readFloat(r);
  for (let x = 0; x < r.w; x++) expect(Math.abs(result[x * 4 + 3] - expected(x, 24, core, width))).toBeLessThan(0.5 / 255 + 1e-6);
  if (hardness === 0) {
    expect(profile.half * 2).toBeCloseTo(26.46, 1);
    expect(values[24]).toBeCloseTo(0.10, 2);
    expect(values[41]).toBeGreaterThan(0);
    expect(values[42]).toBe(0);
  }
  if (hardness === 1) {
    expect(values[20]).toBe(1);
    expect(values[24]).toBeGreaterThan(0);
    expect(values[26]).toBeLessThan(1 / 255);
    expect(values[27]).toBe(0);
  }
});

it('orients ellipse samples, bounds and screen axes consistently through a mirrored and rotated view', () => {
  const d = { ...dab(256.5, 256.5), roundness: 0.43, angle: Math.PI / 3 };
  const profile = roundTip(d.radius, d.roundness, d.angle, 0.5);
  const r = dabBounds(d, profile);
  const c = dabCoverage(d, r, defaultBrush(), null, undefined, profile);
  const cos = Math.cos(d.angle), sin = Math.sin(d.angle);
  expect(r.x).toBeLessThan(256);
  expect(r.y + r.h).toBeGreaterThan(256);
  for (let y = 0; y < r.h; y++) {
    for (let x = 0; x < r.w; x++) {
      const dx = r.x + x - 256, dy = r.y + y - 256;
      const dist = Math.hypot((dx * cos + dy * sin) * 0.43, dy * cos - dx * sin);
      expect(c[y * r.w + x]).toBeCloseTo(expected(dist, 24 * 0.43, 0.63, 0.29), 6);
    }
  }
  const v = new ViewTransform();
  v.panX = 40; v.panY = 60; v.zoom = .33; v.rotation = -.3; v.flipH = true;
  const axes = roundTipScreenAxes(profile, v.matrix());
  const center = v.docToScreen(d.x, d.y);
  const major = profile.half / d.roundness;
  const end = v.docToScreen(d.x + cos * major, d.y + sin * major);
  expect(axes[0] * profile.half).toBeCloseTo(end.x - center.x);
  expect(axes[1] * profile.half).toBeCloseTo(end.y - center.y);
});

it('partitions 5000px support without seams or scratch larger than one megapixel', () => {
  const d = dab(2048.5, 2048.5, 2500);
  const profile = roundTip(d.radius, d.roundness, d.angle, 0);
  const bounds = dabBounds(d, profile);
  const regions = [...dabRegions(bounds)];
  expect(regions.length).toBeGreaterThan(64);
  expect(regions.reduce((sum, r) => sum + r.w * r.h, 0)).toBe(bounds.w * bounds.h);
  expect(Math.max(...regions.map(r => r.w * r.h))).toBe(1 << 20);
  expect(regions.some(r => !roundTipHitsRect(d.x, d.y, profile, r))).toBe(true);
  const row = regions.filter(r => r.y <= 2048 && r.y + r.h > 2048);
  const scratch = new Float32Array(1024);
  for (const region of row) {
    const r = { ...region, y: 2048, h: 1 };
    const result = dabCoverage(d, r, defaultBrush(), null, scratch, profile);
    expect(result).toBe(scratch);
    for (const x of [0, r.w - 1]) expect(result[x]).toBeCloseTo(expected(Math.abs(r.x + x - 2048), 2500, 0, .664), 6);
  }
});

it('keeps direct-tile and normal compositing equal for soft dabs, zero opacity, gaps and batches', () => {
  const w = 460, h = 340;
  const seed = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < seed.length; i++) seed[i] = Math.floor(i * 73.27) % 256;
  const reference = TiledRaster.fromPixels(w, h, 4, 8, seed);
  const optimized = reference.clone();
  const original = reference.clone();
  const region = { x: -90, y: -40, w: 640, h: 480 };
  const ctx = (raster: TiledRaster) => ({ target: { raster, x: 0, y: 0, channels: 4 as const },
    original, selection: null, canvas: region, lockAlpha: false });
  const color = { r: .4139, g: .123, b: .9991 };
  const slow = new PaintOp(ctx(reference), color, 'normal', false, color, true);
  const fast = new BatchedPaintOp(ctx(optimized), color, false, true);
  const b = defaultBrush();
  const groups = [
    [dab(248, 220, 90)],
    [{ ...dab(180, 100, 70), opacity: 0 }, { ...dab(430, 255, 100), opacity: .5 }],
    [{ ...dab(285, 255, 150), opacity: .43 }, { ...dab(256, 290, 150), opacity: .43 }],
  ];
  for (const group of groups) {
    if (group.length > 1) fast.beginBatch();
    for (const d of group) {
      const profile = roundTip(d.radius, d.roundness, d.angle, b.hardness);
      const r = dabBounds(d, profile);
      const coverage = dabCoverage(d, r, b, null, undefined, profile);
      slow.apply(d, coverage, r);
      fast.apply(d, coverage, r);
    }
    if (group.length > 1) fast.endBatch();
    expect(optimized.readPixels(region)).toEqual(reference.readPixels(region));
  }
});
