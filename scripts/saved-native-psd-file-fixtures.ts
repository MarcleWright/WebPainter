import { createHash } from 'node:crypto';
import { mkdirSync, truncateSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CelenneDocument } from '../src/document/document';
import { createAdjustmentLayer, createGroupLayer, createPixelLayer, createShapeLayer, createTextLayer } from '../src/document/layerFactory';
import { createNative, encodeNative, inspectNative } from '../src/document/native';
import { defaultAdjustment } from '../src/adjustments/types';
import { TiledRaster } from '../src/image-engine/tiledRaster';
import { knot } from '../src/vector/types';
import { SAVED_NATIVE_PSD_FILE_BUDGET } from '../src/embedded/saved-native-psd-file-contract';

const directory = process.argv[2];
if (!directory) throw new Error('Pass an empty caller-owned fixture directory.');
mkdirSync(directory, { recursive: true });
const cases: Record<string, { nativeId: string; sourceHash: string; bytes: number; width?: number; height?: number; layerCount?: number }> = {};
function put(name: string, bytes: Uint8Array) {
  const { id, width, height, layerCount } = inspectNative(bytes);
  cases[name] = { nativeId: id, sourceHash: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, width, height, layerCount };
  writeFileSync(join(directory, name + '.wpnative'), bytes, { flag: 'wx', mode: 0o600 });
}
const document = (name: string, width: number, height: number) =>
  new CelenneDocument(name, { width, height, resolution: 72, colorMode: 'rgb', bitDepth: 8 });

const legacy = document('Layered saved Native compatibility', 80, 40);
const group = createGroupLayer('Nested layers');
legacy.insertLayer(group);
const pixels = createPixelLayer('Half-transparent marker', 8);
pixels.raster.writePixels({ x: 1, y: 1, w: 1, h: 1 }, new Uint8ClampedArray([64, 128, 192, 128]));
pixels.mask = { raster: new TiledRaster(1, 8, 0), x: 1, y: 1, enabled: false, linked: true, density: .8, feather: 3 };
pixels.mask.raster.writePixels({ x: 2, y: 3, w: 1, h: 1 }, new Uint8ClampedArray([255]));
legacy.insertLayer(pixels, group);
const line = createShapeLayer('Reverse live line', {
  fillRule: 'nonzero', subpaths: [{ closed: true, op: 'combine', knots: [knot(2, 2), knot(24, 3), knot(25, 7), knot(3, 6)] }],
}, { kind: 'line', x: 25, y: 7, w: -24, h: -6, lineWidth: 3 }, 8);
legacy.insertLayer(line, group);
legacy.insertLayer(createAdjustmentLayer(defaultAdjustment('curves'), 'Curves'));
const text = createTextLayer('Editable text', 8, 4, 12);
text.text.runs[0].style.fontFamily = 'Arial';
text.text.runs[0].style.openTypeFeatures = ['liga'];
text.text.runs[0].style.variationAxes = { wght: 550 };
text.text.paragraphs[0].style.composer = 'celenne';
text.text.paragraphs[0].style.opticalMargins = true;
text.missingFonts = ['Unavailable family'];
text.raster.writePixels({ x: 8, y: 12, w: 1, h: 1 }, new Uint8ClampedArray([0, 220, 60, 255]));
text.usingPreservedPixels = true;
legacy.insertLayer(text);
put('legacy-layered', encodeNative(legacy));
put('legacy-blank', createNative(48, 32, 'Legacy blank'));
put('pixel-limit', createNative(6145, 4096, 'Above background pixel limit'));
put('axis-limit', createNative(8193, 1, 'Above background axis limit'));
const layers = document('Above background layer limit', 80, 40);
for (let i = 1; i <= 17; i++) layers.insertLayer(createPixelLayer(`Layer ${i}`, 8));
put('layer-limit', encodeNative(layers));
const dense = document('Above background dense byte limit', 6144, 4096);
for (let i = 1; i <= 2; i++) {
  const layer = createPixelLayer(`Sparse full extent ${i}`, 8);
  layer.visible = false;
  for (const [x, y] of [[0, 0], [6143, 4095]]) layer.raster.writePixels({ x, y, w: 1, h: 1 }, new Uint8ClampedArray([10, 20, 30, 255]));
  dense.insertLayer(layer);
}
put('dense-limit', encodeNative(dense));

const large = document('High entropy saved Native beyond browser ceiling', 6144, 4096);
const noise = new Uint8ClampedArray(6144 * 4096 * 4);
let state = 0xd8394b31;
for (let i = 0; i < noise.length; i += 4) {
  state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
  noise[i] = state & 255; noise[i + 1] = (state >>> 8) & 255; noise[i + 2] = (state >>> 16) & 255; noise[i + 3] = 255;
}
large.insertLayer(createPixelLayer('Opaque high entropy', 8, TiledRaster.fromPixels(6144, 4096, 4, 8, noise)));
const foreground = createPixelLayer('One-pixel foreground', 8);
foreground.raster.writePixels({ x: 20, y: 20, w: 1, h: 1 }, new Uint8ClampedArray([200, 123, 56, 255]));
large.insertLayer(foreground);
put('high-entropy', encodeNative(large));

const tooLarge = join(directory, 'input-limit.wpnative');
writeFileSync(tooLarge, '', { flag: 'wx', mode: 0o600 });
truncateSync(tooLarge, SAVED_NATIVE_PSD_FILE_BUDGET.inputBytes + 1);
cases['input-limit'] = { nativeId: 'size-rejected-before-decoding', sourceHash: '0'.repeat(64), bytes: SAVED_NATIVE_PSD_FILE_BUDGET.inputBytes + 1 };
writeFileSync(join(directory, 'samples.json'), JSON.stringify(cases, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ directory: resolve(directory), cases }));
