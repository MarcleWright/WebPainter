import { createHash } from 'node:crypto';
import { readPsd } from 'ag-psd';
import { describe, expect, it } from 'vitest';
import { defaultAdjustment } from '../../src/adjustments/types';
import { CelenneDocument } from '../../src/document/document';
import { createAdjustmentLayer, createGroupLayer, createPixelLayer, createShapeLayer, createTextLayer } from '../../src/document/layerFactory';
import { createNative, encodeNative, inspectNative } from '../../src/document/native';
import type { LayerMask } from '../../src/document/types';
import { exportSavedNativePsd } from '../../src/embedded/saved-native-psd';
import { TiledRaster } from '../../src/image-engine/tiledRaster';
import { ensureAgPsd } from '../../src/psd/agpsdSetup';
import { PsdOutputSizeLimitError } from '../../src/psd/container';
import { exportPsd } from '../../src/psd/export';
import { knot, type VectorPath } from '../../src/vector/types';

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const request = (native: Uint8Array, expectedNativeId: string) => ({
  kind: 'saved-native-psd' as const, version: 1 as const, native, expectedNativeId, expectedSourceHash: sha(native),
});
const document = (width = 80, height = 40) => new CelenneDocument('Saved native PSD', { width, height, resolution: 72, colorMode: 'rgb', bitDepth: 8 });
const path: VectorPath = {
  fillRule: 'nonzero',
  subpaths: [{ closed: true, op: 'combine', knots: [knot(2, 2), knot(24, 3), knot(25, 7), knot(3, 6)] }],
};
function mask(fill: number, changes: Partial<LayerMask> = {}): LayerMask {
  return { raster: new TiledRaster(1, 8, fill), x: 0, y: 0, enabled: true, linked: true, density: 1, feather: 0, ...changes };
}

describe('fixed client saved Native PSD', () => {
  it('preserves stored layer facts and gives structured notices for only the explained downgrades', async () => {
    const doc = document();
    const group = createGroupLayer('Nested layers');
    doc.insertLayer(group);
    const pixels = createPixelLayer('Half-transparent marker', 8);
    pixels.raster.writePixels({ x: 1, y: 1, w: 1, h: 1 }, new Uint8ClampedArray([64, 128, 192, 128]));
    pixels.mask = mask(0, { x: 1, y: 1, enabled: false, density: .8, feather: 3 });
    pixels.mask.raster.writePixels({ x: 2, y: 3, w: 1, h: 1 }, new Uint8ClampedArray([255]));
    doc.insertLayer(pixels, group);
    const line = createShapeLayer('Reverse live line', path, { kind: 'line', x: 25, y: 7, w: -24, h: -6, lineWidth: 3 }, 8);
    doc.insertLayer(line, group);
    const curve = createAdjustmentLayer(defaultAdjustment('curves'), 'Curves');
    doc.insertLayer(curve);
    const text = createTextLayer('Editable text', 8, 4, 12);
    text.text.runs[0].style.fontFamily = 'Arial';
    text.text.runs[0].style.openTypeFeatures = ['liga'];
    text.text.runs[0].style.variationAxes = { wght: 550 };
    text.text.paragraphs[0].style.composer = 'celenne';
    text.text.paragraphs[0].style.opticalMargins = true;
    text.missingFonts = ['Unavailable family'];
    doc.insertLayer(text);
    const native = encodeNative(doc);
    const result = await exportSavedNativePsd(request(native, doc.id));
    expect(result.status).toBe('success');
    if (result.status !== 'success') throw Error(result.detail);
    expect(result).toMatchObject({ nativeId: doc.id, sourceHash: sha(native), psdHash: sha(result.psd), width: 80, height: 40 });
    expect(result.notices.map(item => item.code).sort()).toEqual([
      'live-line-custom', 'text-composer', 'text-missing-font', 'text-opentype', 'text-optical-margins', 'text-variable-axis',
    ]);
    expect(result.notices.find(item => item.code === 'text-missing-font')).toMatchObject({ fonts: ['Unavailable family'] });
    expect(line.origin?.kind).toBe('line');
    const options = { now: new Date('2026-11-27T01:00:00Z') };
    const ordinary = exportPsd(doc, options);
    const sized = exportPsd(doc, { ...options, maximumOutputBytes: ordinary.byteLength, initialWriterBytes: 64 * 1024 });
    expect(sized).toEqual(ordinary);
    expect(() => exportPsd(doc, { ...options, maximumOutputBytes: ordinary.byteLength - 1 })).toThrow(PsdOutputSizeLimitError);
    expect(sized.byteOffset).toBe(0);
    expect(sized.buffer.byteLength).toBe(sized.byteLength);
    ensureAgPsd();
    const psd = readPsd(result.psd, { useImageData: true, skipThumbnail: true });
    expect(psd).toMatchObject({ width: 80, height: 40, colorMode: 3, bitsPerChannel: 8 });
    const children = psd.children ?? [];
    const groupPsd = children.find(layer => layer.name === group.name);
    const linePsd = groupPsd?.children?.find(layer => layer.name === line.name);
    expect(linePsd?.vectorMask?.paths).toHaveLength(1);
    expect(linePsd?.vectorOrigination).toBeUndefined();
    const pixelPsd = groupPsd?.children?.find(layer => layer.name === pixels.name);
    expect(pixelPsd?.mask).toMatchObject({ defaultColor: 0, disabled: true, userMaskDensity: .8, userMaskFeather: 3, left: 3, top: 4 });
    expect(children.find(layer => layer.name === curve.name)?.adjustment?.type).toBe('curves');
    expect(children.find(layer => layer.name === text.name)?.text?.text).toBe('Editable text');
  });

  it('fails closed on source substitution, invalid Native, and unsupported saved modes', async () => {
    const doc = document();
    const shape = createShapeLayer('Live rectangle', path, { kind: 'rectangle', x: 2, y: 3, w: 30, h: 18 }, 8);
    doc.insertLayer(shape);
    const native = encodeNative(doc);
    expect(await exportSavedNativePsd(request(native, 'another-document'))).toMatchObject({ status: 'error', code: 'invalid-native' });
    expect(await exportSavedNativePsd({ ...request(native, doc.id), expectedSourceHash: '0'.repeat(64) })).toMatchObject({ status: 'error', code: 'invalid-native' });
    expect(await exportSavedNativePsd(request(native, doc.id))).toMatchObject({ status: 'error', code: 'unsupported', layerName: shape.name });
    expect(await exportSavedNativePsd(request(new Uint8Array(40), doc.id))).toMatchObject({ status: 'error', code: 'invalid-native' });
    const vertical = document(), layer = createTextLayer('Vertical text', 8, 1, 1);
    layer.text.orientation = 'vertical';
    vertical.insertLayer(layer);
    expect(await exportSavedNativePsd(request(encodeNative(vertical), vertical.id))).toMatchObject({ status: 'error', code: 'unsupported', layerName: layer.name });
    const adjustment = document();
    adjustment.insertLayer(createAdjustmentLayer(defaultAdjustment('levels'), 'Levels'));
    expect(await exportSavedNativePsd(request(encodeNative(adjustment), adjustment.id))).toMatchObject({ status: 'error', code: 'unsupported', layerName: 'Levels' });
    const oversized = createNative(8192, 4096);
    expect(await exportSavedNativePsd(request(oversized, inspectNative(oversized).id))).toMatchObject({ status: 'error', code: 'limit' });
    const unlinked = document(), masked = createPixelLayer('Unlinked mask', 8);
    masked.mask = mask(0, { linked: false });
    unlinked.insertLayer(masked);
    expect(await exportSavedNativePsd(request(encodeNative(unlinked), unlinked.id))).toMatchObject({ status: 'error', code: 'unsupported', layerName: masked.name });
  });

  it('rejects a tiny sparse hidden layer before it can allocate huge off-canvas dense data', async () => {
    const doc = document();
    const sparse = createPixelLayer('Sparse hidden layer', 8);
    sparse.visible = false;
    for (const x of [-20_000, 20_000]) sparse.raster.writePixels({ x, y: 0, w: 1, h: 1 }, new Uint8ClampedArray([0, 0, 0, 255]));
    doc.insertLayer(sparse);
    const native = encodeNative(doc);
    expect(native.length).toBeLessThan(1024 * 1024);
    expect(await exportSavedNativePsd(request(native, doc.id))).toMatchObject({ status: 'error', code: 'limit', layerName: sparse.name });
  });

  it.each([
    ['saved', '命名路径'],
    ['work', 'Work Path'],
    ['clipping', 'Clipping Path'],
  ] as const)('rejects a standalone %s document path', async (kind, name) => {
    const doc = document();
    doc.paths.push({ id: 'standalone-path', kind, name, path });
    const result = await exportSavedNativePsd(request(encodeNative(doc), doc.id));
    expect(result).toEqual({
      kind: 'saved-native-psd-result', version: 1,
      status: 'error', code: 'unsupported', detail: 'Standalone document paths prevent saved PSD export.',
    });
  });

  it('allows exactly 72 MiB of dense bounds and rejects the next RGBA pixel', async () => {
    const doc = document(4096, 4096);
    // The sparse Native is small, but the exporter has to read both complete rectangles.
    for (const height of [4096, 512]) {
      const layer = createPixelLayer(`Extent ${height}`, 8);
      for (const [x, y] of [[0, 0], [4095, height - 1]]) {
        layer.raster.writePixels({ x, y, w: 1, h: 1 }, new Uint8ClampedArray([7, 21, 55, 255]));
      }
      doc.insertLayer(layer);
    }
    const exact = encodeNative(doc);
    expect(exact.length).toBeLessThan(2 * 1024 * 1024);
    expect(await exportSavedNativePsd(request(exact, doc.id))).toMatchObject({ status: 'success', width: 4096, height: 4096 });
    const excess = createPixelLayer('One pixel over budget', 8);
    excess.visible = false;
    excess.raster.writePixels({ x: 0, y: 0, w: 1, h: 1 }, new Uint8ClampedArray([11, 20, 80, 255]));
    doc.insertLayer(excess);
    expect(await exportSavedNativePsd(request(encodeNative(doc), doc.id))).toMatchObject({
      status: 'error', code: 'limit', layerName: excess.name,
    });
  }, 30_000);

  it('counts dense all-black mask fallback cumulatively even when every layer is hidden', async () => {
    const doc = document(3072, 3072);
    for (let index = 0; index < 2; index++) {
      const group = createGroupLayer(`Mask group ${index}`);
      group.mask = mask(0);
      group.visible = false;
      doc.insertLayer(group);
    }
    const native = encodeNative(doc);
    expect(native.length).toBeLessThan(4096);
    expect(await exportSavedNativePsd(request(native, doc.id))).toMatchObject({ status: 'error', code: 'limit', layerName: 'Mask group 1' });
  });
});
