import { Reader } from '../psd/binary';
import type { ChannelRecord, InfoBlock, LayerRecord, PsdContainer, ResourceBlock } from '../psd/container';
import { PSD_IMPORT_MAX_NATIVE_BYTES, type PsdImportNotice } from './psd-import-contract';
import { requirePsd } from './psd-import-errors';
import { PsdImportMetadata, supportedLayerBlendKeys } from './psd-import-metadata';
import type { VerifiedText } from './psd-import-text';

const MiB = 1024 * 1024;
const MAX_AXIS = 8192;
const MAX_PIXELS = 4096 ** 2;
const MAX_LAYERS = 16;
const MAX_GROUP_DEPTH = 8;
const MAX_DENSE_BYTES = 160 * MiB;
const MAX_TILE_BYTES = PSD_IMPORT_MAX_NATIVE_BYTES;
const tileSize = 256;
export interface PsdBounds {
  top: number; left: number; bottom: number; right: number; width: number; height: number;
}

export interface LayerFacts {
  name: string;
  kind: 'pixel' | 'group' | 'divider' | 'text' | 'adjustment';
  bounds: PsdBounds;
  mask: PsdBounds | null;
  section: number;
  text?: VerifiedText;
  vectorMask?: { enabled: boolean; invert: boolean; linked: boolean };
}

function frame(r: Reader): Reader {
  return new Reader(r.bytesN(r.u32()));
}

function padding(r: Reader, max: number) {
  requirePsd(r.remaining <= max && r.bytesN(r.remaining).every(value => value === 0), 'Invalid PSD section padding.');
}

function pascal(r: Reader, alignment: number) {
  const size = r.u8(), name = String.fromCharCode(...r.bytesN(size));
  const pad = (alignment - (size + 1) % alignment) % alignment;
  requirePsd(r.bytesN(pad).every(value => value === 0), 'Invalid PSD Pascal-string padding.');
  return name;
}

function readBounds(r: Reader): PsdBounds {
  const top = r.i32(), left = r.i32(), bottom = r.i32(), right = r.i32();
  const width = right - left, height = bottom - top;
  requirePsd(width >= 0 && height >= 0 && ((!width && !height) || (width && height)), 'Invalid layer or mask rectangle.');
  requirePsd(width <= MAX_AXIS && height <= MAX_AXIS && width * height <= MAX_PIXELS &&
    [top, left, bottom, right].every(value => value >= -65536 && value <= 65536),
    'Layer or mask rectangle exceeds the import limits.', 'limit');
  return { top, left, bottom, right, width, height };
}

function tileBytes(bounds: PsdBounds, bytesPerPixel: number, local: boolean) {
  if (!bounds.width || !bounds.height) return 0;
  const x = local ? 0 : bounds.left, y = local ? 0 : bounds.top;
  const axisTiles = (offset: number, size: number) => Math.ceil((offset + size) / tileSize) - Math.floor(offset / tileSize);
  return axisTiles(x, bounds.width) * axisTiles(y, bounds.height) * tileSize ** 2 * bytesPerPixel;
}

function validateRle(bytes: Uint8Array, width: number, rows: number) {
  const r = new Reader(bytes);
  const table = new DataView(r.bytesN(rows * 2).buffer, bytes.byteOffset, rows * 2);
  for (let row = 0; row < rows; row++) {
    const runs = r.bytesN(table.getUint16(row * 2));
    let output = 0;
    for (let index = 0; index < runs.length;) {
      const command = runs[index++];
      if (command === 128) continue;
      if (command > 128) {
        requirePsd(index < runs.length, 'Truncated PackBits repeat.');
        index++;
        output += 257 - command;
      } else {
        const count = command + 1;
        index += count;
        requirePsd(index <= runs.length, 'Truncated PackBits literal.');
        output += count;
      }
      requirePsd(output <= width, 'PackBits row expands beyond its declared width.');
    }
    requirePsd(output === width, 'PackBits row does not match its declared width.');
  }
  requirePsd(!r.remaining, 'PackBits channel contains trailing bytes.');
}

function validatePixels(compression: number, bytes: Uint8Array, width: number, rows: number) {
  requirePsd(compression === 0 || compression === 1, 'Only RAW and PackBits RLE PSD channels are supported.', 'unsupported');
  if (!width || !rows) {
    requirePsd(!bytes.length, 'Invalid empty layer channel.');
  } else if (compression === 0) {
    requirePsd(bytes.length === width * rows, 'RAW channel length differs from its declared size.');
  } else {
    validateRle(bytes, width, rows);
  }
}

function readExtra(r: Reader, alignment: number, metadata: PsdImportMetadata, scope: 'global' | 'layer'): InfoBlock[] {
  const blocks: InfoBlock[] = [], seen = new Set<string>();
  while (r.remaining >= 12) {
    const sig = r.sig(), key = r.sig();
    requirePsd(sig === '8BIM', 'Unknown PSD additional-info signature.');
    requirePsd(!seen.has(key), 'Duplicate PSD additional-info block.');
    seen.add(key);
    const length = r.u32();
    metadata.account(length + 12);
    blocks.push({ sig, key, data: r.bytesN(length) });
    const pad = (alignment - length % alignment) % alignment;
    if (pad) {
      // Some writers include padding in the length or start the next block immediately.
      const next = r.bytes.subarray(r.offset, r.offset + 4);
      const nextIsSignature = next.length === 4 && String.fromCharCode(...next) === '8BIM';
      if (!nextIsSignature) {
        requirePsd(r.bytesN(pad).every(value => value === 0), 'Invalid PSD additional-info padding.');
      }
    }
  }
  padding(r, scope === 'global' ? 3 : 1);
  return blocks;
}

function readMask(bytes: Uint8Array): { bounds: PsdBounds; generated: boolean } | null {
  if (!bytes.length) return null;
  const r = new Reader(bytes);
  const bounds = readBounds(r);
  const fill = r.u8(), flags = r.u8();
  if (flags === 8) {
    requirePsd(fill === 0 && bytes.length === 20 && bounds.width > 0 && bounds.height > 0,
      'Unsupported Photoshop vector-mask raster cache.', 'unsupported');
    padding(r, 2);
    return { bounds, generated: true };
  }
  requirePsd((fill === 0 || fill === 255) && (flags & ~18) === 0 && r.remaining < 18,
    'This PSD pixel mask uses unsupported flags or real mask data.', 'unsupported');
  if (flags & 16) {
    const parameters = r.u8();
    requirePsd(parameters > 0 && !(parameters & ~3), 'This PSD mask has unsupported parameters.', 'unsupported');
    if (parameters & 1) r.u8();
    if (parameters & 2) {
      const value = new DataView(r.bytes.buffer, r.bytes.byteOffset, r.length).getFloat64(r.offset);
      r.skip(8);
      requirePsd(Number.isFinite(value) && value >= 0 && value <= 1000, 'The pixel mask feather is unsupported.', 'unsupported');
    }
  }
  padding(r, 3);
  return { bounds, generated: false };
}

function layersFrom(r: Reader, metadata: PsdImportMetadata) {
  const count = r.remaining ? r.i16() : 0;
  requirePsd(Math.abs(count) <= MAX_LAYERS * 2, 'The PSD layer count exceeds the import limit.', 'limit');
  const entries: Array<{ record: LayerRecord; facts: LayerFacts; lengths: number[]; generatedMask?: PsdBounds }> = [];
  let denseBytes = 0, tiles = 0;
  for (let index = 0; index < Math.abs(count); index++) {
    const bounds = readBounds(r);
    const count = r.u16();
    requirePsd(count <= 5, 'PSD layer has too many color or mask channels.', 'unsupported');
    const ids = new Set<number>(), lengths: number[] = [];
    for (let channel = 0; channel < count; channel++) {
      const id = r.i16();
      requirePsd(id >= -2 && id <= 2, 'Unsupported PSD layer channel.', 'unsupported');
      requirePsd(!ids.has(id), 'Duplicate PSD layer channel.');
      ids.add(id);
      lengths.push(r.u32());
    }
    const blendSig = r.sig(), blendKey = r.sig(), opacity = r.u8(), clipping = r.u8(), flags = r.u8(), filler = r.u8();
    requirePsd(blendSig === '8BIM' && supportedLayerBlendKeys.has(blendKey) && clipping <= 1 && !(flags & ~27) && !filler,
      'This PSD layer uses unsupported blending or flags.', 'unsupported');
    const extra = frame(r);
    const maskData = extra.bytesN(extra.u32()), maskInfo = readMask(maskData), mask = maskInfo?.bounds ?? null;
    const blendingRanges = extra.bytesN(extra.u32());
    requirePsd(Boolean(mask) === ids.has(-2), 'PSD user mask rectangle and channel disagree.');
    requirePsd(!blendingRanges.length || (blendingRanges.length <= 40 && blendingRanges.length % 8 === 0 &&
      blendingRanges.every((value, i) => value === (i % 4 < 2 ? 0 : 255))), 'Non-default blend ranges are unsupported.', 'unsupported');
    const name = pascal(extra, 4);
    metadata.account(maskData.length + blendingRanges.length + name.length + 24, false);
    const originalBlocks = readExtra(extra, 2, metadata, 'layer');
    const facts: LayerFacts = { bounds, mask: maskInfo?.generated ? null : mask, name, kind: 'pixel', section: 0 };
    const blocks = metadata.layerBlocks(originalBlocks, facts);
    if (facts.section) facts.kind = facts.section === 3 ? 'divider' : 'group';
    if (maskInfo?.generated) {
      requirePsd(facts.kind === 'pixel' && facts.vectorMask, 'A vector-mask raster cache must accompany a verified pixel-layer vector mask.', 'unsupported', facts.name);
      metadata.notices.add('compatibility-resources-omitted');
    }
    requirePsd((facts.kind !== 'divider' || !mask) && (['text', 'pixel'].includes(facts.kind) || !bounds.width) &&
      (facts.kind !== 'text' || bounds.width > 0) && (!(flags & 16) || !bounds.width) && (facts.kind === 'group' || blendKey !== 'pass'),
      'Layer records contradict their claimed layer kind or lack saved text pixels.', 'unsupported', facts.name);
    if (bounds.width) requirePsd([0, 1, 2].every(id => ids.has(id)), 'Nonempty RGB layer is missing a color channel.', 'invalid-psd', facts.name);
    denseBytes += bounds.width * bounds.height * 4 + (mask ? mask.width * mask.height * 5 : 0);
    tiles += tileBytes(bounds, 4, true) + (mask ? tileBytes(mask, 1, false) : 0);
    requirePsd(Number.isSafeInteger(denseBytes + tiles) && denseBytes <= MAX_DENSE_BYTES && tiles <= MAX_TILE_BYTES,
      'The PSD layer and mask expansion exceeds the import budget.', 'limit', facts.name);
    const channels: ChannelRecord[] = Array.from(ids, id => ({ id, data: new Uint8Array() }));
    entries.push({ record: { ...bounds, channels, blendSig, blendKey, opacity, clipping, flags, filler, maskData, blendingRanges, name, blocks },
      lengths, facts, generatedMask: maskInfo?.generated ? maskInfo.bounds : undefined });
  }
  let depth = 0, logical = 0;
  for (const { record, lengths, facts, generatedMask } of entries) {
    if (facts.section === 3) {
      depth++;
      requirePsd(depth <= MAX_GROUP_DEPTH, 'PSD groups exceed the import depth limit.', 'limit');
    } else {
      logical++;
      if (facts.section) {
        requirePsd(depth > 0, 'PSD group has no matching divider.');
        depth--;
      }
    }
    for (let index = 0; index < record.channels.length; index++) {
      const ch = record.channels[index];
      const reader = new Reader(r.bytesN(lengths[index]));
      const bounds = ch.id === -2 ? (generatedMask ?? facts.mask!) : facts.bounds;
      validatePixels(reader.u16(), reader.bytesN(reader.remaining), bounds.width, bounds.height);
      ch.data = reader.bytes;
    }
    if (generatedMask) {
      record.maskData = new Uint8Array();
      record.channels = record.channels.filter(channel => channel.id !== -2);
    }
  }
  requirePsd(depth === 0, 'PSD layer group is not closed.');
  requirePsd(logical <= MAX_LAYERS, 'PSD logical layers exceed the import limit.', 'limit');
  padding(r, 3);
  return { count, entries, logical };
}

export function preflightPsd(bytes: Uint8Array) {
  const r = new Reader(bytes);
  requirePsd(r.sig() === '8BPS', 'Invalid Photoshop document signature.');
  requirePsd(r.u16() === 1, 'Only Photoshop PSD v1 is supported.', 'unsupported');
  requirePsd(r.bytesN(6).every(value => value === 0), 'PSD header reserved bytes are nonzero.');
  const channels = r.u16(), height = r.u32(), width = r.u32(), depth = r.u16(), colorMode = r.u16();
  requirePsd(depth === 8 && colorMode === 3 && (channels === 3 || channels === 4), 'Only RGB8 PSD without extra channels is supported.', 'unsupported');
  requirePsd(width > 0 && height > 0 && width <= MAX_AXIS && height <= MAX_AXIS && width * height <= MAX_PIXELS,
    'PSD canvas exceeds the import size limit.', 'limit');
  const colorModeData = frame(r).bytes;
  requirePsd(!colorModeData.length, 'Unexpected RGB PSD color-mode payload.');
  const resourceFrame = frame(r);
  const metadata = new PsdImportMetadata();
  const resources: ResourceBlock[] = [];
  while (resourceFrame.remaining) {
    const sig = resourceFrame.sig(), id = resourceFrame.u16();
    requirePsd(sig === '8BIM', 'Invalid PSD image resource signature.');
    const name = pascal(resourceFrame, 2), length = resourceFrame.u32();
    metadata.account(length + name.length + 12);
    const data = resourceFrame.bytesN(length);
    if (length % 2) requirePsd(resourceFrame.u8() === 0, 'Invalid PSD resource padding.');
    if (metadata.resource(id, data)) resources.push({ sig, id, name, data });
  }
  metadata.completeResources();
  const layerMask = frame(r);
  const layerInfo = layerMask.remaining ? frame(layerMask) : new Reader(new Uint8Array());
  const { count, entries, logical } = layersFrom(layerInfo, metadata);
  if (layerMask.length) metadata.globalMask(frame(layerMask).bytes);
  const globalBlocks = metadata.globalBlocks(readExtra(layerMask, 4, metadata, 'global'), entries.map(entry => entry.facts));
  requirePsd(channels === 3 ? count >= 0 : count < 0 && logical > 0,
    'The PSD composite alpha channel has no unambiguous layer-count marker.', 'unsupported');
  if (!count) {
    const flat: PsdBounds = { top: 0, left: 0, bottom: height, right: width, width, height };
    requirePsd(tileBytes(flat, 4, true) <= MAX_TILE_BYTES && width * height * 4 <= 64 * MiB,
      'The flattened PSD exceeds the import budget.', 'limit');
    metadata.notices.add('flat-composite');
  }
  const imageCompression = r.u16(), imageData = r.bytesN(r.remaining);
  validatePixels(imageCompression, imageData, width, height * channels);
  const container: PsdContainer = { version: 1, channels, width, height, depth, colorMode, colorModeData, resources,
    layers: entries.map(entry => entry.record), mergedAlphaIsTransparency: count < 0, layerInfoLocation: 'section',
    globalMaskInfo: new Uint8Array(), globalBlocks, imageCompression, imageData };
  const tree: LayerFacts[][] = [[]];
  for (const { facts } of entries) {
    if (facts.kind === 'divider') tree.push([]);
    else if (facts.kind === 'group') {
      const children = tree.pop()!;
      tree[tree.length - 1].push(facts, ...children);
    } else tree[tree.length - 1].push(facts);
  }
  return { container, layers: tree[0], notices: [...metadata.notices] as PsdImportNotice[], txt2: metadata.txt2 };
}
