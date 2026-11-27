import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CelenneDocument } from '../../src/document/document';
import { createGroupLayer, createPixelLayer, createTextLayer } from '../../src/document/layerFactory';
import { decodeNative, encodeNative } from '../../src/document/native';
import { convertPsdToNative } from '../../src/embedded/psd-import';
import { preflightPsd } from '../../src/embedded/psd-import-structure';
import { encodeMergedRLE, parseContainer, serializeContainer, type PsdContainer } from '../../src/psd/container';
import { exportPsd } from '../../src/psd/export';
import { importPsd } from '../../src/psd/import';
import { knot } from '../../src/vector/types';

const request = (psd: Uint8Array) => ({ kind: 'psd-import' as const, version: 1 as const, psd });
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const bytes = (...values: number[]) => Uint8Array.from(values);
const ascii = (value: string) => new TextEncoder().encode(value);
const block = (key: string, data = new Uint8Array()) => ({ sig: '8BIM', key, data });

function flat(): PsdContainer {
  return {
    version: 1, channels: 3, width: 3, height: 2, depth: 8, colorMode: 3, colorModeData: bytes(),
    resources: [], layers: [], mergedAlphaIsTransparency: false, layerInfoLocation: 'section',
    globalMaskInfo: bytes(), globalBlocks: [], imageCompression: 0,
    imageData: bytes(1, 2, 3, 4, 5, 6, 11, 12, 13, 14, 15, 16, 21, 22, 23, 24, 25, 26),
  };
}

function document() {
  return new CelenneDocument('Editable test file', { width: 23, height: 18, resolution: 72, colorMode: 'rgb', bitDepth: 8 });
}

function layered(withText: 'point' | 'paragraph' | false = false) {
  const doc = document();
  const layer = createPixelLayer('Visible pixel', 8);
  layer.raster.writePixels({ x: 3, y: 5, w: 1, h: 1 }, new Uint8ClampedArray([14, 70, 201, 160]));
  const group = createGroupLayer('Test group');
  doc.insertLayer(group);
  doc.insertLayer(layer, group);
  const hidden = createPixelLayer('Hidden pixel', 8);
  hidden.visible = false;
  doc.insertLayer(hidden, group);
  if (withText) {
    const text = createTextLayer('Example text', 8, 4, 7);
    text.text.runs[0].style.fontFamily = 'Arial';
    text.raster.writePixels({ x: 4, y: 7, w: 1, h: 1 }, new Uint8ClampedArray([0, 0, 0, 255]));
    if (withText === 'paragraph') {
      text.text.kind = 'paragraph';
      text.text.box = { x: 0, y: 0, w: 16, h: 10 };
    }
    doc.insertLayer(text, group);
  }
  return parseContainer(exportPsd(doc, { now: new Date('2026-11-27T01:00:00Z') }));
}

function withPointSentinel(source: PsdContainer) {
  const ty = source.layers.flatMap(layer => layer.blocks).find(block => block.key === 'TySh')!;
  const offset = ty.data.length - 16;
  const view = new DataView(ty.data.buffer, ty.data.byteOffset, ty.data.byteLength);
  for (let index = 0; index < 4; index++) {
    expect(Number.isNaN(view.getFloat32(offset + index * 4))).toBe(true);
    view.setUint32(offset + index * 4, 0xfff7ffff);
  }
  return { ty, offset };
}

async function requireSuccess(source: PsdContainer) {
  const psd = serializeContainer(source);
  const result = await convertPsdToNative(request(psd));
  if (result.status !== 'success') throw Error(result.detail);
  expect(result.sourceHash).toBe(sha(psd));
  expect(result.nativeHash).toBe(sha(result.native));
  expect(result.native.byteOffset).toBe(0);
  expect(result.native.buffer.byteLength).toBe(result.native.byteLength);
  return { result, doc: decodeNative(result.native).doc };
}

describe('fixed client PSD import', () => {
  it.each([0, 1])('decodes a witnessed zero-layer RGB3 composite with compression %i once', async compression => {
    const source = flat();
    if (compression) {
      source.imageCompression = compression;
      source.imageData = encodeMergedRLE([source.imageData.subarray(0, 6), source.imageData.subarray(6, 12),
        source.imageData.subarray(12, 18)], 3, 2, 1, false);
    }
    const { doc, result } = await requireSuccess(source);
    expect(result.notices).toContain('flat-composite');
    expect(result).toMatchObject({ width: 3, height: 2, nativeId: doc.id });
    const layer = doc.allLayers()[0];
    if (layer.kind !== 'pixel') throw Error(layer.kind);
    expect(layer.raster.readPixels({ x: 2, y: 1, w: 1, h: 1 })).toEqual(new Uint8ClampedArray([6, 16, 26, 255]));
  });

  it('preserves RGB4 layer pixels and ignores the valid but contradictory composite', async () => {
    const source = layered();
    source.imageCompression = 0;
    source.imageData = new Uint8Array(source.width * source.height * source.channels).fill(255);
    expect(source.channels).toBe(4);
    const group = source.layers.find(l => l.blocks.some(b => b.key === 'lsct' && b.data[3] === 1))!;
    group.blocks.find(b => b.key === 'lsct')!.data.set(ascii('mul '), 8);
    const { doc, result } = await requireSuccess(source);
    expect(result.notices).not.toContain('flat-composite');
    expect(doc.allLayers().map(l => [l.kind, l.name, l.visible])).toEqual([
      ['group', 'Test group', true], ['pixel', 'Visible pixel', true], ['pixel', 'Hidden pixel', false],
    ]);
    expect(doc.allLayers()[0].blendMode).toBe('multiply');
    const layer = doc.allLayers()[1];
    if (layer.kind !== 'pixel') throw Error(layer.kind);
    expect(layer.raster.readPixels({ x: 0, y: 0, w: 1, h: 1 })).toEqual(new Uint8ClampedArray([14, 70, 201, 160]));
    layer.raster.writePixels({ x: 0, y: 0, w: 1, h: 1 }, new Uint8ClampedArray([1, 3, 5, 200]));
    const reopened = decodeNative(encodeNative(doc)).doc.allLayers()[1];
    if (reopened.kind !== 'pixel') throw Error(reopened.kind);
    expect(reopened.raster.readPixels({ x: 0, y: 0, w: 1, h: 1 })).toEqual(new Uint8ClampedArray([1, 3, 5, 200]));
  });

  it('categorizes skipped preview and source fields and keeps them out of the decoder', async () => {
    const source = flat();
    for (const id of [1036, 1058, 1088]) source.resources.push({ sig: '8BIM', id, name: '', data: new Uint8Array(19).fill(255) });
    const { result } = await requireSuccess(source);
    expect(result.notices).toEqual(['preview-omitted', 'source-metadata-omitted', 'compatibility-resources-omitted', 'flat-composite']);
    source.resources.push({ sig: '8BIM', id: 5555, name: '', data: bytes() });
    expect(await convertPsdToNative(request(serializeContainer(source)))).toMatchObject({ status: 'error', code: 'unsupported' });
  });

  it('keeps PSD guides and Native grid defaults only in the strict import', async () => {
    const source = flat();
    const data = bytes(0, 0, 0, 1, 0, 0, 2, 64, 0, 0, 4, 128, 0, 0, 0, 2,
      0, 0, 1, 168, 0, 0, 0, 2, 144, 1);
    source.resources.push({ sig: '8BIM', id: 1032, name: '', data });
    const { doc, result } = await requireSuccess(source);
    expect(doc.grid).toEqual(document().grid);
    expect(doc.guides.map(({ orientation, position }) => ({ orientation, position }))).toEqual([
      { orientation: 'vertical', position: 13.25 }, { orientation: 'horizontal', position: 20.5 },
    ]);
    expect(result.notices).toContain('compatibility-resources-omitted');
    expect(importPsd(serializeContainer(source), 'Legacy PSD').doc.grid.spacing).toBe(576);
  });

  it('retains known background lock bits and rejects higher bits and actual artboard blocks', async () => {
    const source = layered();
    const record = source.layers.find(layer => layer.right > layer.left)!;
    let protection = record.blocks.find(block => block.key === 'lspf');
    if (!protection) {
      protection = block('lspf');
      record.blocks.push(protection);
    }
    protection.data = bytes(0, 0, 0, 13);
    const { doc } = await requireSuccess(source);
    expect(doc.allLayers().find(layer => layer.name === 'Visible pixel')?.locks).toEqual({
      transparency: true, pixels: false, position: true, artboard: true, all: false,
    });
    protection.data[3] = 16;
    expect(await convertPsdToNative(request(serializeContainer(source)))).toMatchObject({
      status: 'error', code: 'unsupported', detail: 'Unsupported PSD layer locks.',
    });
    protection.data[3] = 13;
    record.blocks.push(block('artb', bytes(0, 0, 0, 16)));
    expect(await convertPsdToNative(request(serializeContainer(source)))).toMatchObject({
      status: 'error', code: 'unsupported', detail: 'Unsupported PSD layer block artb.',
    });
  });

  it.each([2, 3])('rejects compression %i in both a layer and the composite', async compression => {
    const source = layered();
    const ch = source.layers.find(l => l.right > l.left)!.channels[0];
    const original = ch.data;
    ch.data = bytes(0, compression);
    expect(await convertPsdToNative(request(serializeContainer(source)))).toMatchObject({ status: 'error', code: 'unsupported' });
    ch.data = original;
    source.imageCompression = compression;
    expect(await convertPsdToNative(request(serializeContainer(source)))).toMatchObject({ status: 'error', code: 'unsupported' });
  });

  it('rejects contradictory alpha, malformed rows, truncated sections, duplicate channels, and alternate records', async () => {
    for (const change of [
      (s: PsdContainer) => { s.mergedAlphaIsTransparency = false; },
      (s: PsdContainer) => { s.imageData = s.imageData.subarray(0, -2); },
      (s: PsdContainer) => { const l = s.layers.find(l => l.right > l.left)!; l.channels[1].id = l.channels[0].id; },
      (s: PsdContainer) => { s.globalBlocks.push(block('Layr')); },
      (s: PsdContainer) => { s.layers[0].blocks.push(block('SoLd')); },
      (s: PsdContainer) => { s.layers[0].blocks.push(block('lrFX')); },
      (s: PsdContainer) => { s.layers[0].blocks.push(block('levl')); },
    ]) {
      const source = layered();
      change(source);
      expect(await convertPsdToNative(request(serializeContainer(source)))).toMatchObject({ status: 'error' });
    }
    const source = flat();
    const psd = serializeContainer(source);
    expect(await convertPsdToNative(request(psd.subarray(0, 29)))).toMatchObject({ status: 'error', code: 'invalid-psd' });
    source.channels = 4;
    expect(await convertPsdToNative(request(serializeContainer(source)))).toMatchObject({ status: 'error', code: 'unsupported' });
  });

  it('drops only the exact non-rendering Photoshop global mask markers', async () => {
    const source = layered();
    source.globalMaskInfo = bytes(0, 0, 255, 255, 0, 0, 0, 0, 0, 0, 0, 50, 128, 0, 0, 0);
    const filterMask = bytes(0, 0, 255, 255, 0, 0, 0, 0, 0, 0, 0, 50);
    source.globalBlocks.push(block('FMsk', filterMask));
    expect(preflightPsd(serializeContainer(source)).notices).toContain('compatibility-resources-omitted');
    source.globalMaskInfo[12] = 127;
    expect(await convertPsdToNative(request(serializeContainer(source)))).toMatchObject({ status: 'error', code: 'unsupported' });
    source.globalMaskInfo[12] = 128;
    filterMask[11] = 51;
    expect(await convertPsdToNative(request(serializeContainer(source)))).toMatchObject({ status: 'error', code: 'unsupported' });
  });

  it('bounds Txt2 depth and rejects malformed or incompatible legacy TySh coordinates', async () => {
    const source = layered('point');
    const { ty, offset: sentinel } = withPointSentinel(source);
    const { doc } = await requireSuccess(source);
    const text = doc.allLayers().find(l => l.kind === 'text');
    expect(text?.text).toMatchObject({ kind: 'point', box: null, text: 'Example text', transform: [1, 0, 0, 1, 4, 7] });
    const original = ty.data;
    ty.data = original.slice();
    ty.data[sentinel + 4] = 0;
    expect(await convertPsdToNative(request(serializeContainer(source)))).toMatchObject({ status: 'error', code: 'invalid-psd' });
    ty.data = original;
    const txt = source.globalBlocks.find(b => b.key === 'Txt2')!;
    const originalTxt = txt.data;
    const range = /\/6\s*\[\s*-1(?:\.0+)?\s+-1(?:\.0+)?\s*\]/.exec(Buffer.from(originalTxt).toString('latin1'));
    expect(range).not.toBeNull();
    txt.data = new Uint8Array(Buffer.concat([
      originalTxt.subarray(0, range!.index), ascii('/6 [ 0 1 ]'), originalTxt.subarray(range!.index + range![0].length),
    ]));
    expect(await convertPsdToNative(request(serializeContainer(source)))).toMatchObject({
      status: 'error', code: 'unsupported', detail: 'Photoshop type on a path is unsupported.',
    });
    txt.data = ascii('/1 ' + '[ '.repeat(26) + '0 ' + '] '.repeat(26));
    expect(await convertPsdToNative(request(serializeContainer(source)))).toMatchObject({ status: 'error', code: 'limit' });
    const paragraph = layered('paragraph');
    withPointSentinel(paragraph);
    expect(await convertPsdToNative(request(serializeContainer(paragraph)))).toMatchObject({ status: 'error', code: 'invalid-psd' });
  });

  it('rejects a real Photoshop type-on-path file and bounded failures across metadata and expansion', async () => {
    const path = new Uint8Array(readFileSync(new URL('../fixtures/photoshop/text/text-path-curve.psd', import.meta.url)));
    expect(await convertPsdToNative(request(path))).toMatchObject({ status: 'error', code: 'unsupported' });
    const oversized = flat();
    oversized.resources.push({ sig: '8BIM', id: 1036, name: '', data: new Uint8Array(4 * 1024 * 1024) });
    expect(await convertPsdToNative(request(serializeContainer(oversized)))).toMatchObject({ status: 'error', code: 'limit' });
    const dense = layered();
    const example = dense.layers.find(l => l.right > l.left)!;
    dense.layers = Array.from({ length: 3 }, () => ({ ...example, top: 0, left: 0, bottom: 4096, right: 4096,
      blocks: example.blocks.filter(item => item.key !== 'lyid') }));
    const rejection = await convertPsdToNative(request(serializeContainer(dense)));
    expect(rejection).toMatchObject({ status: 'error', code: 'limit' });
  });

  it('checks the Adobe vector raster cache bytes before discarding only that cache', async () => {
    const doc = document(), layer = createPixelLayer('Vector masked pixels', 8);
    layer.raster.writePixels({ x: 3, y: 5, w: 1, h: 1 }, new Uint8ClampedArray([12, 40, 90, 128]));
    layer.vectorMask = {
      enabled: true, linked: true, invert: false, density: 1, feather: 0,
      path: { fillRule: 'nonzero', subpaths: [{ closed: true, op: 'combine',
        knots: [knot(1, 1), knot(10, 1), knot(10, 12), knot(1, 12)] }] },
    };
    doc.insertLayer(layer);
    const source = parseContainer(exportPsd(doc));
    const record = source.layers[0];
    record.flags = 8; // Adobe's independent vector mask leaves the layer pixels significant.
    record.maskData = bytes(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 8, 0, 0);
    const ch = { id: -2, data: bytes(0, 0, 255) };
    record.channels.push(ch);
    const converted = await requireSuccess(source);
    expect(converted.doc.allLayers()[0]).toMatchObject({ kind: 'pixel', mask: null, vectorMask: {
      enabled: true, linked: true, invert: false, path: { fillRule: 'nonzero' },
    } });
    expect(converted.result.notices).toContain('compatibility-resources-omitted');
    ch.data = bytes(0, 3);
    expect(await convertPsdToNative(request(serializeContainer(source)))).toMatchObject({ status: 'error', code: 'unsupported' });
    ch.data = bytes(0, 0, 255);
    record.maskData[16] = 255;
    expect(await convertPsdToNative(request(serializeContainer(source)))).toMatchObject({ status: 'error', code: 'unsupported' });
    record.maskData[16] = 0;
    record.blocks = record.blocks.filter(item => item.key !== 'vmsk' && item.key !== 'vsms');
    expect(await convertPsdToNative(request(serializeContainer(source)))).toMatchObject({ status: 'error', code: 'unsupported' });
  });
});
