import { applyAdjustmentToStraight } from '../adjustments/apply';
import type { Adjustment, ColorBalanceTriple, CurvePoint, HueSatRange, HueSatValues } from '../adjustments/types';

export const FLAT_IMAGE_ADJUSTMENTS_VERSION = 1;

const MAX_AXIS = 8192;
const MAX_PIXELS = 20_000_000;
const BLOCK_PIXELS = 16_384;
const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
const arrayTag = Object.getOwnPropertyDescriptor(typedArray, Symbol.toStringTag)!.get!;
const arrayBuffer = Object.getOwnPropertyDescriptor(typedArray, 'buffer')!.get!;
const byteLength = Object.getOwnPropertyDescriptor(typedArray, 'byteLength')!.get!;
const byteOffset = Object.getOwnPropertyDescriptor(typedArray, 'byteOffset')!.get!;
const bufferByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;

type FlatAdjustment = Extract<Adjustment, { type: 'curves' | 'hueSaturation' | 'colorBalance' }>;

function fields<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new TypeError('Expected a flat image adjustment object.');
  const prototype = Object.getPrototypeOf(value);
  if ((prototype !== Object.prototype && prototype !== null) || Reflect.ownKeys(value).length !== keys.length)
    throw new TypeError('Unexpected flat image adjustment fields.');
  const result = {} as Record<K, unknown>;
  for (const key of keys) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (!property || !('value' in property)) throw new TypeError('Missing flat image adjustment field.');
    result[key] = property.value;
  }
  return result;
}

function list(value: unknown, minimum: number, maximum: number): unknown[] {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum ||
      Reflect.ownKeys(value).length !== value.length + 1) throw new TypeError('Invalid flat image adjustment list.');
  return Array.from({ length: value.length }, (_, index) => {
    const property = Object.getOwnPropertyDescriptor(value, index);
    if (!property || !('value' in property)) throw new TypeError('Invalid flat image adjustment list entry.');
    return property.value;
  });
}

function number(value: unknown, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum || value > maximum)
    throw new RangeError('Flat image adjustment number is outside its supported range.');
  return value;
}

function integer(value: unknown, minimum: number, maximum: number): number {
  const coordinate = number(value, minimum, maximum);
  if (!Number.isInteger(coordinate)) throw new RangeError('Flat image adjustment coordinate must be an integer.');
  return coordinate;
}

function curve(value: unknown): CurvePoint[] {
  let previous = -1;
  return list(value, 2, 32).map(entry => {
    const point = fields(entry, ['x', 'y']);
    const x = integer(point.x, 0, 255);
    const y = integer(point.y, 0, 255);
    if (x <= previous) throw new RangeError('Curve input points must be strictly increasing.');
    previous = x;
    return { x, y };
  });
}

function hueValues(value: Record<keyof HueSatValues, unknown>): HueSatValues {
  return {
    hue: number(value.hue, -180, 180),
    saturation: number(value.saturation, -100, 100),
    lightness: number(value.lightness, -100, 100),
  };
}

function hueRange(value: unknown): HueSatRange {
  const entry = fields(value, ['hue', 'saturation', 'lightness', 'range']);
  const range = list(entry.range, 4, 4).map(degree => integer(degree, 0, 359)) as HueSatRange['range'];
  let arc = 0;
  for (let index = 1; index < range.length; index++) {
    const distance = (range[index] - range[index - 1] + 360) % 360;
    if (distance === 0) throw new RangeError('Hue range stops must be distinct.');
    arc += distance;
  }
  if (arc >= 360) throw new RangeError('Hue range must follow one clockwise arc.');
  return { ...hueValues(entry), range };
}

function balance(value: unknown): ColorBalanceTriple {
  return list(value, 3, 3).map(component => number(component, -100, 100)) as ColorBalanceTriple;
}

function parseAdjustments(values: unknown): FlatAdjustment[] {
  const seen = new Set<FlatAdjustment['type']>();
  return list(values, 0, 3).map(value => {
    if (!value || typeof value !== 'object') throw new TypeError('Expected a flat image adjustment object.');
    const type: unknown = Object.getOwnPropertyDescriptor(value, 'type')?.value;
    if ((type !== 'curves' && type !== 'hueSaturation' && type !== 'colorBalance') || seen.has(type))
      throw new TypeError('Unknown or repeated flat image adjustment.');
    seen.add(type);
    switch (type) {
      case 'curves': {
        const entry = fields(value, ['type', 'rgb', 'red', 'green', 'blue']);
        return { type, rgb: curve(entry.rgb), red: curve(entry.red), green: curve(entry.green), blue: curve(entry.blue) };
      }
      case 'hueSaturation': {
        const entry = fields(value, ['type', 'colorize', 'master', 'ranges']);
        if (entry.colorize !== false) throw new TypeError('Flat image adjustments v1 do not support Colorize.');
        const master = hueValues(fields(entry.master, ['hue', 'saturation', 'lightness']));
        return { type, colorize: false, master, ranges: list(entry.ranges, 0, 6).map(hueRange) };
      }
      case 'colorBalance': {
        const entry = fields(value, ['type', 'shadows', 'midtones', 'highlights', 'preserveLuminosity']);
        if (typeof entry.preserveLuminosity !== 'boolean') throw new TypeError('Expected a preserveLuminosity flag.');
        return { type, shadows: balance(entry.shadows), midtones: balance(entry.midtones),
          highlights: balance(entry.highlights), preserveLuminosity: entry.preserveLuminosity };
      }
    }
  });
}

export function validateFlatImageAdjustments(values: unknown): void {
  parseAdjustments(values);
}

function rgbaView(value: Uint8Array | Uint8ClampedArray, size: number): Uint8ClampedArray {
  const tag = arrayTag.call(value);
  if (tag !== 'Uint8Array' && tag !== 'Uint8ClampedArray')
    throw new TypeError('Expected a Uint8Array or Uint8ClampedArray view.');
  const buffer = arrayBuffer.call(value);
  // The ArrayBuffer intrinsic rejects SharedArrayBuffer and accepts a genuine buffer from any realm.
  bufferByteLength.call(buffer);
  if (byteLength.call(value) !== size) throw new RangeError('RGBA byte length must exactly match the image size.');
  return new Uint8ClampedArray(buffer, byteOffset.call(value), size);
}

/** Applies an ordered recipe in place to an exclusively owned, straight sRGB RGBA8 view. */
export function applyFlatImageAdjustments(rgba: Uint8Array | Uint8ClampedArray, width: number, height: number, values: unknown): void {
  if (!Number.isInteger(width) || width < 1 || width > MAX_AXIS ||
      !Number.isInteger(height) || height < 1 || height > MAX_AXIS || width * height > MAX_PIXELS)
    throw new RangeError('Flat image size exceeds v1 limits.');
  // Parse into fresh data so the adjustment core's identity cache cannot reuse stale mutable parameters.
  const adjustments = parseAdjustments(values);
  const pixels = rgbaView(rgba, width * height * 4);
  if (!adjustments.length) return;

  const block = new Float32Array(Math.min(BLOCK_PIXELS * 4, pixels.length));
  for (let start = 0; start < pixels.length; start += block.length) {
    const length = Math.min(block.length, pixels.length - start);
    for (let i = 0; i < length; i++) block[i] = pixels[start + i] / 255;
    for (const adjustment of adjustments) applyAdjustmentToStraight(adjustment, block, length / 4);
    for (let i = 0; i < length; i += 4) {
      const offset = start + i;
      if (!pixels[offset + 3]) continue;
      pixels[offset] = Math.round(block[i] * 255);
      pixels[offset + 1] = Math.round(block[i + 1] * 255);
      pixels[offset + 2] = Math.round(block[i + 2] * 255);
    }
  }
}
