/** Synchronous, per-input-batch optimization of the ordinary RGBA8 Normal PaintOp. */
import { StrokeOp } from './paintOps';
import type { StrokeContext } from './paintOps';
import { MAX_DAB_REGION_PIXELS, type Dab } from './engine';
import { U8_TO_FLOAT } from '../image-engine/pixels';
import { tileRange, TILE_SIZE, TiledRaster } from '../image-engine/tiledRaster';
import { blendStraightPixel } from '../image-engine/blend';
import { union, type Rect } from '../image-engine/rect';
import type { RGB } from '../color/types';

export class BatchedPaintOp extends StrokeOp {
  private stroke = new TiledRaster(1, 32);
  private coverage = new Float32Array(0);
  private original = new Float32Array(0);
  private output = new Float32Array(0);
  private merged = new Float32Array(0);
  private touched = new Uint8Array(0);
  private rects: Rect[] = [];
  private pending: Rect | null = null;
  private opacity = 1;
  private batching = false;
  constructor(ctx: StrokeContext, private color: RGB, private erase: boolean, private directRound = false) { super(ctx); }
  beginBatch(): void { this.batching = true; }
  endBatch(): void { try { this.flush(); } finally { this.batching = false; } }
  private mix(out: Float32Array, i: number, amount: number): void {
    if (!(amount > 0)) return;
    if (this.erase) out[i + 3] *= 1 - amount;
    else blendStraightPixel('normal', out, i, this.color.r, this.color.g, this.color.b, amount, false);
  }
  protected dab(d: Dab, cov: Float32Array, r: Rect): void {
    const lr = this.local(r), n = lr.w * lr.h;
    // Bound every retained work buffer by a fixed maximum, not the number of input samples.
    if (n > MAX_DAB_REGION_PIXELS) throw new Error('Batched brush region exceeds its supported size');
    const next = union(this.pending, lr)!;
    // Different opacity must not be applied retroactively to a previous dab rectangle.
    if (this.pending && (d.opacity !== this.opacity || next.w * next.h > MAX_DAB_REGION_PIXELS || this.rects.length >= 128)) this.flush();
    if (this.directRound) {
      this.accumulateRound(lr, cov, d.flow);
      if (this.batching) { this.pending = union(this.pending, lr); this.rects.push(lr); this.opacity = d.opacity; }
      else this.writeRound(lr, d.opacity);
      return;
    }
    if (this.coverage.length < n) this.coverage = new Float32Array(n);
    const S = this.stroke.readFloat(lr, 0, this.coverage);
    for (let i = 0; i < n; i++) { const c = cov[i] * d.flow; if (c > 0) S[i] = S[i] + (1 - S[i]) * c; }
    this.stroke.writeFloat(lr, S); // preserve per-dab Float32 rounding, even inside a batch
    if (this.batching) { this.pending = union(this.pending, lr); this.rects.push(lr); this.opacity = d.opacity; return; }
    if (this.erase) { this.writeErase(lr, S, d.opacity); return; }
    if (this.original.length < n * 4) this.original = new Float32Array(n * 4);
    const out = this.ctx.original.readFloat(lr, 0, this.original);
    for (let i = 0; i < n; i++) this.mix(out, i * 4, S[i] * d.opacity);
    this.ctx.target.raster.writeFloat(lr, out);
  }
  private writeErase(r: Rect, S: Float32Array, opacity: number, touched?: Uint8Array): void {
    const {tx0, ty0, tx1, ty1} = tileRange(r), ts = TILE_SIZE;
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
      const src = this.ctx.original.getTile(tx, ty)?.data;
      const dst = this.ctx.target.raster.writableTile(tx, ty).data;
      for (let y = Math.max(r.y, ty * ts); y < Math.min(r.y + r.h, (ty + 1) * ts); y++) {
        for (let x = Math.max(r.x, tx * ts); x < Math.min(r.x + r.w, (tx + 1) * ts); x++) {
          const i = (y - r.y) * r.w + x - r.x;
          if (touched && !touched[i]) continue;
          const j = ((y - ty * ts) * ts + x - tx * ts) * 4 + 3, a = src?.[j] ?? 0, e = S[i] * opacity;
          // The old path rounds in Float32 before RGBA8 quantization. RGB is unchanged by erasing.
          dst[j] = e > 0 ? Math.fround(U8_TO_FLOAT[a] * (1 - e)) * 255 : a;
        }
      }
    }
  }

  /** Accumulate into stroke tiles without copying their rectangle to and from a staging array. */
  private accumulateRound(r: Rect, cov: Float32Array, flow: number): void {
    const { tx0, ty0, tx1, ty1 } = tileRange(r), ts = TILE_SIZE;
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
      const ox = tx * ts, oy = ty * ts;
      const startX = Math.max(r.x, ox), endX = Math.min(r.x + r.w, ox + ts);
      const startY = Math.max(r.y, oy), endY = Math.min(r.y + r.h, oy + ts);
      const stroke = this.stroke.writableTile(tx, ty).data;
      for (let y = startY; y < endY; y++) {
        let src = (y - r.y) * r.w + startX - r.x;
        let dst = (y - oy) * ts + startX - ox;
        for (let x = startX; x < endX; x++, src++, dst++) {
          const c = cov[src] * flow;
          if (c > 0) stroke[dst] += (1 - stroke[dst]) * c;
        }
      }
    }
  }

  /** Same Normal source-over and Float32-to-byte rounding as PaintOp, on native tiles. */
  private writeRound(r: Rect, opacity: number, touched?: Uint8Array): void {
    const { tx0, ty0, tx1, ty1 } = tileRange(r), ts = TILE_SIZE;
    const { r: sr, g: sg, b: sb } = this.color;
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
      const ox = tx * ts, oy = ty * ts;
      const startX = Math.max(r.x, ox), endX = Math.min(r.x + r.w, ox + ts);
      const startY = Math.max(r.y, oy), endY = Math.min(r.y + r.h, oy + ts);
      const stroke = this.stroke.getTile(tx, ty)?.data;
      if (!stroke) continue;
      const orig = this.ctx.original.getTile(tx, ty)?.data;
      const dst = this.ctx.target.raster.writableTile(tx, ty).data;
      for (let y = startY; y < endY; y++) {
        let i = (y - oy) * ts + startX - ox;
        let mask = (y - r.y) * r.w + startX - r.x;
        for (let x = startX; x < endX; x++, i++, mask++) {
          if (touched && !touched[mask]) continue;
          const alpha = stroke[i] * opacity, at = i * 4;
          if (!(alpha > 0)) {
            if (stroke[i] > 0) {
              dst[at] = orig?.[at] ?? 0;
              dst[at + 1] = orig?.[at + 1] ?? 0;
              dst[at + 2] = orig?.[at + 2] ?? 0;
              dst[at + 3] = orig?.[at + 3] ?? 0;
            }
            continue;
          }
          const ab = orig ? U8_TO_FLOAT[orig[at + 3]] : 0;
          if (ab === 0) {
            dst[at] = Math.fround(sr) * 255;
            dst[at + 1] = Math.fround(sg) * 255;
            dst[at + 2] = Math.fround(sb) * 255;
            dst[at + 3] = Math.fround(alpha) * 255;
            continue;
          }
          if (ab === 1) {
            const keep = 1 - alpha;
            dst[at] = Math.fround(alpha * sr + keep * U8_TO_FLOAT[orig![at]]) * 255;
            dst[at + 1] = Math.fround(alpha * sg + keep * U8_TO_FLOAT[orig![at + 1]]) * 255;
            dst[at + 2] = Math.fround(alpha * sb + keep * U8_TO_FLOAT[orig![at + 2]]) * 255;
            dst[at + 3] = 255;
            continue;
          }
          const weight = (1 - alpha) * ab;
          const ao = alpha + weight;
          const k1 = alpha * (1 - ab), k2 = alpha * ab;
          dst[at] = Math.fround((k1 * sr + k2 * sr + weight * U8_TO_FLOAT[orig![at]]) / ao) * 255;
          dst[at + 1] = Math.fround((k1 * sg + k2 * sg + weight * U8_TO_FLOAT[orig![at + 1]]) / ao) * 255;
          dst[at + 2] = Math.fround((k1 * sb + k2 * sb + weight * U8_TO_FLOAT[orig![at + 2]]) / ao) * 255;
          dst[at + 3] = Math.fround(ao) * 255;
        }
      }
    }
  }

  private flush(): void {
    const r = this.pending; if (!r) return;
    const n = r.w * r.h;
    if (this.touched.length < n) this.touched = new Uint8Array(n);
    this.touched.fill(0, 0, n);
    for (const q of this.rects) for (let y = q.y; y < q.y + q.h; y++) {
      const at = (y - r.y) * r.w + q.x - r.x; this.touched.fill(1, at, at + q.w);
    }
    if (this.directRound) {
      this.writeRound(r, this.opacity, this.touched);
      this.pending = null;
      this.rects = [];
      return;
    }
    if (this.merged.length < n) this.merged = new Float32Array(n);
    const S = this.stroke.readFloat(r, 0, this.merged);
    if (this.erase) this.writeErase(r, S, this.opacity, this.touched);
    else {
      if (this.original.length < n * 4) this.original = new Float32Array(n * 4);
      if (this.output.length < n * 4) this.output = new Float32Array(n * 4);
      const original = this.ctx.original.readFloat(r, 0, this.original);
      const out = this.ctx.target.raster.readFloat(r, 0, this.output);
      for (let i = 0; i < n; i++) if (this.touched[i]) {
        this.mix(original, i * 4, S[i] * this.opacity);
        for (let c = 0; c < 4; c++) out[i * 4 + c] = original[i * 4 + c];
      }
      // Gaps retain the live target: a union must not reapply a new opacity to old stroke pixels.
      this.ctx.target.raster.writeFloat(r, out);
    }
    this.pending = null; this.rects = [];
  }
}
