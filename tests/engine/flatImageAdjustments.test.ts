import { describe, expect, it } from 'vitest';
import { applyAdjustmentToStraight } from '../../src/adjustments/apply';
import { defaultAdjustment, type Adjustment } from '../../src/adjustments/types';
import { applyFlatImageAdjustments, validateFlatImageAdjustments, FLAT_IMAGE_ADJUSTMENTS_VERSION } from '../../src/embedded/flat-image-adjustments';

const curves = defaultAdjustment('curves') as Extract<Adjustment, { type: 'curves' }>;
const hue = defaultAdjustment('hueSaturation') as Extract<Adjustment, { type: 'hueSaturation' }>;
const balance = defaultAdjustment('colorBalance') as Extract<Adjustment, { type: 'colorBalance' }>;
const redReverse = { ...curves, red: [{ x: 0, y: 255 }, { x: 255, y: 0 }] };
const hueRotate = { ...hue, master: { hue: 120, saturation: 0, lightness: 0 } };
const midtoneTint = { ...balance, preserveLuminosity: false, midtones: [20, 0, -10] };

describe('fixed flat image adjustment contract', () => {
  it('keeps an empty or neutral byte buffer exact, including the hidden RGB', () => {
    expect(FLAT_IMAGE_ADJUSTMENTS_VERSION).toBe(1);
    const ramp = Uint8Array.from(Array.from({ length: 256 }, (_, v) => [v, 255 - v, (v * 23) % 256, v]).flat());
    for (const adjustments of [[], [curves], [hue], [balance], [curves, hue, balance]]) {
      const image = ramp.slice();
      expect(() => validateFlatImageAdjustments(adjustments)).not.toThrow();
      applyFlatImageAdjustments(image, 256, 1, adjustments);
      expect(image).toEqual(ramp);
    }
  });

  it('matches the straight float core across blocks and only writes inside the given view', () => {
    const pixels = 512 * 33;
    const initial = Uint8ClampedArray.from({ length: pixels * 4 + 14 }, (_, index) => (index * 37) % 256);
    const input = initial.slice();
    const view = input.subarray(7, 7 + pixels * 4);
    const adjustments = [redReverse, hueRotate, midtoneTint] as Adjustment[];
    const expected = Float32Array.from(view, value => value / 255);
    for (const adjustment of adjustments) applyAdjustmentToStraight(adjustment, expected, pixels);
    applyFlatImageAdjustments(view, 512, 33, adjustments);
    expect(view).toEqual(Uint8ClampedArray.from(expected, value => Math.round(value * 255)));
    expect(input.subarray(0, 7)).toEqual(initial.subarray(0, 7));
    expect(input.subarray(-7)).toEqual(initial.subarray(-7));
  });

  it('preserves recipe order, Alpha, and mutable host parameter updates', () => {
    const a = Uint8Array.of(255, 0, 0, 128);
    const b = a.slice();
    applyFlatImageAdjustments(a, 1, 1, [redReverse, hueRotate]);
    applyFlatImageAdjustments(b, 1, 1, [hueRotate, redReverse]);
    expect([...a]).toEqual([0, 0, 0, 128]);
    expect([...b]).toEqual([255, 255, 0, 128]);
    const editable = structuredClone(hueRotate);
    const red0 = Uint8Array.of(255, 0, 0, 255);
    const red1 = red0.slice();
    applyFlatImageAdjustments(red0, 1, 1, [editable]);
    editable.master.hue = 0;
    applyFlatImageAdjustments(red1, 1, 1, [editable]);
    expect([...red0]).toEqual([0, 255, 0, 255]);
    expect([...red1]).toEqual([255, 0, 0, 255]);
  });

  it('rejects every invalid recipe before applying even its earlier valid adjustment', () => {
    const invalid = [
      [redReverse, redReverse],
      [redReverse, { ...hue, colorize: true }],
      [redReverse, { ...hue, ranges: Array(7).fill(hue.ranges[0]) }],
      [redReverse, { ...hue, ranges: [{ ...hue.ranges[0], range: [0, 90, 45, 100] }] }],
      [redReverse, { ...hue, ranges: [{ ...hue.ranges[0], range: [0, 10, 10, 20] }] }],
      [redReverse, { ...hue, ranges: [{ ...hue.ranges[0], range: [0, Number.MIN_VALUE, 15, 20] }] }],
      [redReverse, { ...hue, ranges: [{ ...hue.ranges[0], range: [0, 0.5, 15, 20] }] }],
      [redReverse, { ...hue, master: { ...hue.master, hue: NaN } }],
      [redReverse, { ...hue, master: { ...hue.master, lightness: 100.001 } }],
      [redReverse, { ...balance, shadows: [Infinity, 0, 0] }],
      [redReverse, { ...balance, midtones: [-100.001, 0, 0] }],
      [redReverse, { ...balance, highlights: [0, 0] }],
      [redReverse, { ...balance, preserveLuminosity: 1 }],
      [redReverse, { ...balance, unexpected: true }],
      [{ ...curves, red: [{ x: 0, y: 1 }, { x: 0, y: 2 }] }],
      [{ ...curves, blue: [{ x: 0, y: 256 }, { x: 255, y: 255 }] }],
      [{ ...curves, rgb: Array.from({ length: 33 }, (_, i) => ({ x: i, y: i })) }],
      [{ ...curves, rgb: [{ x: 0, y: 0 }, { x: Number.MIN_VALUE, y: 20 }, { x: 255, y: 255 }] }],
      [{ ...curves, rgb: [{ x: 0, y: 0.5 }, { x: 255, y: 255 }] }],
      [...Array(1)],
    ];
    for (const recipe of invalid) {
      const input = Uint8Array.of(10, 20, 30, 127);
      expect(() => validateFlatImageAdjustments(recipe)).toThrow();
      expect(() => applyFlatImageAdjustments(input, 1, 1, recipe)).toThrow();
      expect([...input]).toEqual([10, 20, 30, 127]);
    }
  });

  it('applies one-degree hue ramps across zero with exact zero weight at either outer boundary', () => {
    const adjustedReds = (range: [number, number, number, number]) => {
      const pixels = Uint8Array.of(132, 0, 0, 128);
      const adjustment = { ...hue, ranges: [{ hue: 0, saturation: 0, lightness: 40, range }] };
      applyFlatImageAdjustments(pixels, 1, 1, [adjustment]);
      return [...pixels];
    };
    expect(adjustedReds([0, 1, 14, 15])).toEqual([132, 0, 0, 128]);
    expect(adjustedReds([345, 350, 359, 0])).toEqual([132, 0, 0, 128]);
    expect(adjustedReds([358, 359, 0, 1])).toEqual([132, 53, 53, 128]);
    expect(() => validateFlatImageAdjustments([{ ...hue, master: { ...hue.master, hue: .5 } }])).not.toThrow();
  });

  it('checks both axes, area, exact RGBA view length and genuine non-shared byte arrays', () => {
    const input = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
    for (const [width, height] of [[1, 1], [1.01, 2], [0, 2], [8193, 1], [1, 8193], [3641, 5493]]) {
      expect(() => applyFlatImageAdjustments(input, width, height, [redReverse])).toThrow(RangeError);
    }
    expect([...input]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const shared = new Uint8Array(new SharedArrayBuffer(4));
    expect(() => applyFlatImageAdjustments(shared, 1, 1, [redReverse])).toThrow(TypeError);
    expect(() => applyFlatImageAdjustments(Object.setPrototypeOf(new Uint16Array(2), Uint8Array.prototype), 1, 1, [redReverse])).toThrow(TypeError);
    expect(() => applyFlatImageAdjustments(Object.create(Uint8Array.prototype), 1, 1, [redReverse])).toThrow(TypeError);
  });
});
