import { afterEach, describe, expect, it, vi } from 'vitest';
import { allocPixels, maxValue, type BitDepth, type PixelArray } from '../../src/image-engine/pixels';
import { TILE_SIZE, TiledRaster, setTilePager } from '../../src/image-engine/tiledRaster';

const size = TILE_SIZE;
const bytes = (pixels: PixelArray): Buffer => Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);

function writePattern(raster: TiledRaster, tx: number, ty: number, seed: number): void {
  const pixels = allocPixels(raster.depth, size * size * raster.channels);
  const max = maxValue(raster.depth);
  for (let i = 0; i < pixels.length; i += raster.channels) {
    pixels[i] = max * ((i + seed * 3) % 29) / 29;
    if (raster.channels === 4) {
      pixels[i + 1] = max * ((i + seed) % 19) / 19;
      pixels[i + 2] = max * ((i + seed) % 13) / 13;
      pixels[i + 3] = max * ((i + seed) % 3) / 2;
    }
  }
  raster.writePixels({ x: tx * size, y: ty * size, w: size, h: size }, pixels);
}

function expectColdMip(raster: TiledRaster, level = 1, tx = 0, ty = 0) {
  // Empty mip cache, the same authoritative child objects, and no change to the warm raster's generation.
  const cold = new TiledRaster(raster.channels, raster.depth, raster.fill);
  cold.tiles = new Map(raster.tiles);
  const warmTile = raster.levelTile(level, tx, ty);
  const coldTile = cold.levelTile(level, tx, ty);
  expect(Boolean(warmTile)).toBe(Boolean(coldTile));
  if (warmTile && coldTile) {
    expect(bytes(warmTile.data).equals(bytes(coldTile.data))).toBe(true);
  }
  const region = { x: tx * size, y: ty * size, w: size, h: size };
  expect(bytes(raster.readFloat(region, level)).equals(bytes(cold.readFloat(region, level)))).toBe(true);
  return warmTile;
}

afterEach(() => setTilePager(null));

describe('TiledRaster warm mip rebuilds', () => {
  it('matches a cold build after one or multiple in-place child revisions and preserves old buffers', () => {
    const raster = new TiledRaster(4, 8);
    writePattern(raster, 0, 0, 1);
    writePattern(raster, 1, 0, 2);
    writePattern(raster, 0, 1, 3);
    writePattern(raster, 1, 1, 4);
    const before = expectColdMip(raster)!;
    const oldBytes = Buffer.from(bytes(before.data));
    const child = raster.getTile(1, 0);
    const childRev = child!.rev;
    const unchanged = raster.levelTile(1, 0, 0)!;
    expect(unchanged.obj).toBe(before.obj);
    expect(unchanged.rev).toBe(before.rev);

    writePattern(raster, 1, 0, 5);
    expect(raster.getTile(1, 0)).toBe(child);
    expect(child!.rev).toBeGreaterThan(childRev);
    const after = expectColdMip(raster)!;
    expect(after.obj).not.toBe(before.obj);
    expect(after.rev).not.toBe(before.rev);
    expect(after.data.buffer).not.toBe(before.data.buffer);
    expect(bytes(before.data).equals(oldBytes)).toBe(true);

    writePattern(raster, 0, 1, 6);
    writePattern(raster, 1, 1, 7);
    expect(expectColdMip(raster)!.obj).not.toBe(after.obj);
    expect(bytes(before.data).equals(oldBytes)).toBe(true);
  });

  it('recurses through negative coordinates, copy-on-write and snapshot restore in both directions', () => {
    const raster = new TiledRaster(4, 8);
    writePattern(raster, -4, -4, 1);
    writePattern(raster, -3, -4, 2);
    writePattern(raster, -2, -2, 3);
    const initial = expectColdMip(raster, 2, -1, -1)!;
    const undo = raster.snapshot();
    const snapChild = raster.getTile(-3, -4);

    writePattern(raster, -3, -4, 6);
    expect(raster.getTile(-3, -4)).not.toBe(snapChild);
    const painted = expectColdMip(raster, 2, -1, -1)!;
    const redo = raster.snapshot();
    expect(painted.rev).not.toBe(initial.rev);
    expect(bytes(painted.data).equals(bytes(initial.data))).toBe(false);

    raster.restore(undo);
    expect(bytes(expectColdMip(raster, 2, -1, -1)!.data).equals(bytes(initial.data))).toBe(true);
    raster.restore(redo);
    expect(bytes(expectColdMip(raster, 2, -1, -1)!.data).equals(bytes(painted.data))).toBe(true);
    raster.purgeMips();
    const rebuilt = expectColdMip(raster, 2, -1, -1)!;
    expect(rebuilt.rev).not.toBe(painted.rev);
    expect(bytes(rebuilt.data).equals(bytes(painted.data))).toBe(true);
  });

  it('recalculates removed and newly available quadrants and forgets an entirely empty parent', () => {
    const raster = new TiledRaster(4, 8);
    writePattern(raster, 0, 0, 1);
    writePattern(raster, 1, 0, 2);
    expectColdMip(raster);

    raster.writableTile(1, 0).data.fill(0);
    raster.compact();
    expect(raster.getTile(1, 0)).toBeUndefined();
    const reduced = expectColdMip(raster)!;
    expect(reduced.data[(size / 2) * 4 + 3]).toBe(0);
    writePattern(raster, 1, 1, 3);
    expect(expectColdMip(raster)!.rev).not.toBe(reduced.rev);

    raster.clear();
    expect(expectColdMip(raster)).toBeUndefined();
    writePattern(raster, 1, 0, 4);
    expectColdMip(raster);
  });

  it('accounts for changing the sparse fill even when all children retain their identity and revision', () => {
    const raster = new TiledRaster(4, 8);
    writePattern(raster, 0, 0, 1);
    const zero = expectColdMip(raster, 2)!;
    const snap = raster.snapshot();

    raster.fill = 0.5;
    raster.touch();
    const filled = expectColdMip(raster, 2)!;
    expect(filled.obj).not.toBe(zero.obj);
    expect(filled.data[(size * size - 1) * 4]).toBe(128);
    expect(zero.data[(size * size - 1) * 4]).toBe(0);

    raster.restore(snap);
    expect(bytes(expectColdMip(raster, 2)!.data).equals(bytes(zero.data))).toBe(true);
  });

  it('skips reading an unchanged paged RGBA8 child and can retry a failed rebuild', () => {
    const raster = new TiledRaster(4, 8);
    writePattern(raster, 0, 0, 1);
    writePattern(raster, 1, 0, 2);
    const before = expectColdMip(raster)!;
    const beforeBytes = Buffer.from(bytes(before.data));
    const unchanged = raster.getTile(0, 0)!;
    const unchangedBytes = Buffer.from(bytes(unchanged.data));
    unchanged.evict('unchanged');
    writePattern(raster, 1, 0, 3);
    const changed = raster.getTile(1, 0)!;
    const changedBytes = Buffer.from(bytes(changed.data));
    changed.evict('changed');

    const readSync = vi.fn((_: string): Uint8Array | null => null);
    setTilePager({ readSync });
    for (let retry = 0; retry < 2; retry++) {
      expect(() => raster.levelTile(1, 0, 0)).toThrow(/scratch disk/);
      expect(bytes(before.data).equals(beforeBytes)).toBe(true);
    }
    expect(readSync.mock.calls).toEqual([['changed'], ['changed']]);

    readSync.mockImplementation(key => key === 'changed' ? changedBytes : unchangedBytes);
    readSync.mockClear();
    expect(raster.levelTile(1, 0, 0)!.obj).not.toBe(before.obj);
    expect(readSync.mock.calls).toEqual([['changed']]);
    expectColdMip(raster);
  });

  const fallbackFormats: [channels: 1 | 4, depth: BitDepth, fill: number][] = [
    [1, 8, 0], [4, 16, 0], [4, 32, 0], [4, 8, 0.25],
  ];
  it.each(fallbackFormats)('rebuilds all children in the %i-channel %i-bit format with fill %f', (channels, depth, fill) => {
    const raster = new TiledRaster(channels, depth, fill);
    writePattern(raster, 0, 0, 1);
    writePattern(raster, 1, 0, 2);
    expectColdMip(raster);
    const unchanged = raster.getTile(0, 0)!;
    const pageBytes = Buffer.from(bytes(unchanged.data));
    unchanged.evict('fallback-child');
    const readSync = vi.fn((_: string) => pageBytes);
    setTilePager({ readSync });

    writePattern(raster, 1, 0, 3);
    expectColdMip(raster);
    expect(readSync.mock.calls).toEqual([['fallback-child']]);
  });
});
