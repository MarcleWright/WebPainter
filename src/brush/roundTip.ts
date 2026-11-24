import type { BrushSettings } from '../tools/toolTypes';
import type { Affine } from '../image-engine/matrix';
import { roundOut, type Rect } from '../image-engine/rect';

// Adapted from PhotoCraft crates/paint/src/lib.rs and render.rs at
// 7c12f647150f8e7b2e07718f7993b1fcaa57fefe, MIT. See public/licenses/PhotoCraft/LICENSE-MIT.
const tipShape = [
  [0.00, 0.664], [0.14, 0.58], [0.28, 0.50], [0.40, 0.44], [0.52, 0.36],
  [0.63, 0.29], [0.70, 0.24], [0.78, 0.19], [0.84, 0.15], [0.89, 0.11], [1.00, 0.0],
];
const halfGaussian = Math.sqrt(64 * (1 - 0.5 ** (1 / 64)));

export type RoundTip = {
  sizeRatio: number;
  cos: number;
  sin: number;
  minor: number;
  core: number;
  shoulder: number;
  half: number;
  outer: number;
  subpixel: boolean;
};

export function usesComputedRoundTip(b: BrushSettings): boolean {
  return b.tip === 'round' && !b.aliased;
}

export function roundTip(radius: number, roundness: number, angle: number, hardness: number): RoundTip {
  radius = Number.isFinite(radius) ? Math.max(0.25, radius) : 0.25;
  roundness = Number.isFinite(roundness) ? roundness : 1;
  angle = Number.isFinite(angle) ? angle : 0;
  const sizeRatio = Math.min(1, Math.max(0.5 / radius, roundness));
  const minor = Math.max(0.5, radius * sizeRatio);
  const h = Number.isFinite(hardness) ? Math.max(0, Math.min(1, hardness)) * 10 : 0;
  const i = Math.min(Math.floor(h), 9);
  const t = h - i;
  const [core0, shoulder0] = tipShape[i];
  const [core1, shoulder1] = tipShape[i + 1];
  const edge = Math.max(0.25, Math.min(1.2, minor * 0.3));
  const core = Math.max(0, Math.min(minor - edge, (core0 + (core1 - core0) * t) * minor));
  const shoulder = Math.max(edge, (shoulder0 + (shoulder1 - shoulder0) * t) * minor);
  const subpixel = minor < 3;
  return {
    sizeRatio, cos: Math.cos(angle), sin: Math.sin(angle), minor, core, shoulder, subpixel,
    half: core + shoulder * halfGaussian,
    outer: core + 2.6 * shoulder + (subpixel ? 0.75 : 0.5),
  };
}

export function roundFalloff(distance: number, core: number, shoulder: number): number {
  if (distance <= core) return 1;
  const d = (distance - core) / shoulder;
  let c = Math.max(0, 1 - d * d * (1 / 64));
  c *= c;
  c *= c;
  c *= c;
  c *= c;
  c *= c;
  return c * c;
}

export function roundTipBounds(x: number, y: number, tip: RoundTip): Rect {
  const major = tip.outer / tip.sizeRatio;
  const width = Math.hypot(major * tip.cos, tip.outer * tip.sin);
  const height = Math.hypot(major * tip.sin, tip.outer * tip.cos);
  return roundOut(x - width, y - height, x + width, y + height);
}

/** Conservative early rejection for sections of a very large dab. */
export function roundTipHitsRect(x: number, y: number, tip: RoundTip, r: Rect): boolean {
  const { cos, sin, sizeRatio, outer } = tip;
  const w = r.w / 2, h = r.h / 2;
  const dx = r.x + w - x, dy = r.y + h - y;
  const u = Math.max(0, Math.abs(cos * dx + sin * dy) - Math.abs(cos) * w - Math.abs(sin) * h) * sizeRatio;
  const v = Math.max(0, Math.abs(cos * dy - sin * dx) - Math.abs(sin) * w - Math.abs(cos) * h);
  return u * u + v * v < outer * outer;
}

/** Unit circle to the tip's document axes, followed by the linear part of the viewport transform. */
export function roundTipScreenAxes(tip: RoundTip, view: Affine): Affine {
  const [a, b, c, d] = view;
  return [
    (a * tip.cos + c * tip.sin) / tip.sizeRatio, (b * tip.cos + d * tip.sin) / tip.sizeRatio,
    c * tip.cos - a * tip.sin, d * tip.cos - b * tip.sin, 0, 0,
  ];
}
