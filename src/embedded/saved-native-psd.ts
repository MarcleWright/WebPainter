import { parseIccInfo } from '../color/icc';
import type { CelenneDocument } from '../document/document';
import { defaultAdvanced } from '../document/layerFactory';
import { decodeNative, inspectNative } from '../document/native';
import type { Layer } from '../document/types';
import type { Rect } from '../image-engine/rect';
import { PsdOutputSizeLimitError } from '../psd/container';
import { analyzePsdExport, exportPsd, psdPixelMaskBounds, psdTextCompatibilityNotes } from '../psd/export';
import { blendToPsd } from '../psd/mapping';
import { rasterContentBounds } from '../rendering/bounds';
import type { VectorPath } from '../vector/types';
import {
  SAVED_NATIVE_PSD_MAX_AXIS, SAVED_NATIVE_PSD_MAX_DENSE_BYTES, SAVED_NATIVE_PSD_MAX_INPUT_BYTES, SAVED_NATIVE_PSD_MAX_LAYERS,
  SAVED_NATIVE_PSD_MAX_OUTPUT_BYTES, SAVED_NATIVE_PSD_MAX_PIXELS, SAVED_NATIVE_PSD_WORKER_VERSION,
  type SavedNativePsdErrorCode, type SavedNativePsdNotice, type SavedNativePsdRequest, type SavedNativePsdResult,
} from './saved-native-psd-contract';

export type SavedNativePsdBudget = Readonly<{
  inputBytes: number; outputBytes: number; denseBytes: number; axis: number; pixels: number; layers: number;
}>;
const browserBudget: SavedNativePsdBudget = {
  inputBytes: SAVED_NATIVE_PSD_MAX_INPUT_BYTES, outputBytes: SAVED_NATIVE_PSD_MAX_OUTPUT_BYTES, denseBytes: SAVED_NATIVE_PSD_MAX_DENSE_BYTES,
  axis: SAVED_NATIVE_PSD_MAX_AXIS, pixels: SAVED_NATIVE_PSD_MAX_PIXELS, layers: SAVED_NATIVE_PSD_MAX_LAYERS,
};
const exportOptions = { psb: false, maximizeCompatibility: true } as const;
const packet = { kind: 'saved-native-psd-result', version: SAVED_NATIVE_PSD_WORKER_VERSION } as const;

class SavedPsdError extends Error {
  constructor(readonly code: SavedNativePsdErrorCode, message: string, readonly layerName?: string) { super(message); }
}

const unsupported = (message: string, layer?: Layer): never => { throw new SavedPsdError('unsupported', message, layer?.name); };
const limit = (message: string, layer?: Layer): never => { throw new SavedPsdError('limit', message, layer?.name); };

function assertVectorPath(path: VectorPath, doc: CelenneDocument, layer?: Layer) {
  // PSD stores each coordinate as a signed 8.24 value relative to the document size.
  const encodable = (n: number, axis: number) => Number.isFinite(n) && n / axis >= -128 && n / axis < 128;
  if (!path.subpaths.length || path.subpaths.some(subpath => subpath.knots.length < 2 ||
      subpath.knots.some(knot => ![knot.x, knot.inX, knot.outX].every(x => encodable(x, doc.width)) ||
        ![knot.y, knot.inY, knot.outY].every(y => encodable(y, doc.height)))))
    unsupported('A vector path is empty or cannot be encoded without clipping its coordinates.', layer);
}

function assertDefaultBlending(layer: Layer) {
  const defaults = defaultAdvanced();
  const advanced = layer.advanced as unknown as Record<string, unknown>;
  if (Object.keys(advanced).length !== Object.keys(defaults).length ||
      Object.entries(defaults).some(([key, value]) => JSON.stringify(advanced[key]) !== JSON.stringify(value)))
    unsupported('Advanced blending is outside the saved PSD contract.', layer);
}

/** Runs before the exporter reads any dense raster and edits only the temporary decoded document. */
function prepareDocument(doc: CelenneDocument, budget: SavedNativePsdBudget) {
  if (doc.canvas.colorMode !== 'rgb' || doc.canvas.bitDepth !== 8 || doc.channels.length || doc.patterns.size ||
      doc.smartSources.size || doc.slices.length || Object.keys(doc.psd).length)
    unsupported('Only Native v1 RGB8 drawings without extra PSD preservation data are supported.');
  if (doc.profile.icc && parseIccInfo(doc.profile.icc)?.colorSpace !== 'RGB ')
    unsupported('The saved RGB profile could not be verified.');
  if (doc.profile.untagged && doc.profile.icc)
    unsupported('The saved document has conflicting ICC profile settings.');
  const root = doc.root;
  assertDefaultBlending(root);
  if (root.mask || root.vectorMask || root.effects || !root.visible || root.opacity !== 1 || root.fillOpacity !== 1 ||
      root.blendMode !== 'passThrough' || root.clipping || root.x || root.y)
    unsupported('Root group properties cannot be represented as PSD layers.', root);
  if (doc.paths.length) unsupported('Standalone document paths prevent saved PSD export.');

  const notices: SavedNativePsdNotice[] = [];
  const explainable = new Set<string>();
  let denseBytes = 0;
  const compositeBytes = doc.width * doc.height * 4;
  const account = (bounds: Rect | null, layer: Layer, x: number, y: number, bytesPerPixel: number) => {
    if (!bounds) return;
    const { x: left, y: top, w, h } = bounds;
    const pixels = w * h;
    if (![x + left, y + top, x + left + w, y + top + h, w, h, pixels].every(Number.isSafeInteger) ||
        w < 1 || h < 1 || w > budget.axis || h > budget.axis || pixels > budget.pixels)
      limit('A layer or mask bounding box exceeds the saved PSD limits.', layer);
    denseBytes += pixels * bytesPerPixel;
    if (!Number.isSafeInteger(denseBytes + compositeBytes) || denseBytes > budget.denseBytes)
      limit('The cumulative dense layer and mask data exceeds the saved PSD limit.', layer);
  };
  for (const layer of doc.walk()) {
    if (layer.effects || layer.metadata.psd || layer.metadata.unsupported.length)
      unsupported('Layer effects or additional PSD preservation data are unsupported.', layer);
    assertDefaultBlending(layer);
    if ((layer.blendMode === 'passThrough' && layer.kind !== 'group') ||
        (layer.blendMode !== 'normal' && blendToPsd(layer.blendMode) === 'normal'))
      unsupported('This layer blend mode cannot be represented in the saved PSD.', layer);
    if (layer.vectorMask) {
      if (layer.kind === 'shape' || layer.vectorMask.feather || layer.vectorMask.density !== 1)
        unsupported('Additional shape masks or vector mask feather and density are unsupported.', layer);
      assertVectorPath(layer.vectorMask.path, doc, layer);
    }
    if (layer.mask) {
      const mask = layer.mask;
      if (!mask.linked) unsupported('Unlinked pixel masks cannot be preserved in the saved PSD.', layer);
      if (mask.raster.fill !== 0 && mask.raster.fill !== 1)
        unsupported('Only black and white pixel mask defaults are supported.', layer);
      account(psdPixelMaskBounds(mask, doc), layer, mask.x, mask.y, 5);
    }
    switch (layer.kind) {
      case 'group': break;
      case 'adjustment':
        if (layer.adjustment.type !== 'curves') unsupported('Only Curves adjustments are supported.', layer);
        break;
      case 'fill':
        if (layer.fill.type !== 'solid') unsupported('Only solid independent fills are supported.', layer);
        break;
      case 'text':
        if (layer.psdPathText || layer.text.path || layer.text.warp || layer.text.orientation !== 'horizontal' ||
            (layer.text.kind === 'paragraph' && (!layer.text.box || layer.text.box.w <= 0 || layer.text.box.h <= 0)) ||
            (layer.text.kind === 'point' && layer.text.box !== null))
          unsupported('Only horizontal point and paragraph text without a path or warp is supported.', layer);
        for (const note of psdTextCompatibilityNotes(layer)) {
          explainable.add(note.message);
          for (const code of note.codes) notices.push({ code, layerName: layer.name, ...(code === 'text-missing-font' ? { fonts: [...layer.missingFonts] } : {}) });
        }
        break;
      case 'shape': {
        assertVectorPath(layer.path, doc, layer);
        if (!['none', 'solid'].includes(layer.fill.type) || (layer.stroke.enabled && layer.stroke.paint.type !== 'solid'))
          unsupported('Only solid shape paints and no-fill paths are supported.', layer);
        const origin = layer.origin;
        if (origin?.kind === 'line') {
          if (!layer.path.subpaths.some(subpath => subpath.knots.some(knot => knot.x !== subpath.knots[0].x || knot.y !== subpath.knots[0].y)))
            unsupported('The live line has no valid custom vector geometry.', layer);
          layer.origin = { ...origin, kind: 'custom' };
          notices.push({ code: 'live-line-custom', layerName: layer.name });
        } else if (origin && origin.kind !== 'custom') unsupported('This live shape cannot be preserved in the saved PSD.', layer);
        break;
      }
      case 'pixel': break;
      default: unsupported('This layer kind is outside the saved PSD contract.', layer);
    }
    if (layer.kind === 'pixel' || layer.kind === 'text' || layer.kind === 'shape') {
      if (layer.raster.fill !== 0) unsupported('An implicit nontransparent raster fill cannot be preserved.', layer);
      account(rasterContentBounds(layer.raster), layer, layer.x, layer.y, 4);
    }
  }
  if (analyzePsdExport(doc, exportOptions).some(message => !explainable.has(message)))
    unsupported('The PSD exporter reported an unrecognized compatibility issue.');
  return { notices, denseBytes, compositeBytes };
}

async function sha(bytes: Uint8Array) {
  if (!(bytes.buffer instanceof ArrayBuffer)) throw new SavedPsdError('invalid-native', 'Shared buffers are unsupported.');
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
}

type HashBytes = (bytes: Uint8Array) => string | Promise<string>;

async function decodeRequest(request: SavedNativePsdRequest, budget: SavedNativePsdBudget, hashBytes: HashBytes) {
  if (!request || request.kind !== 'saved-native-psd' || request.version !== SAVED_NATIVE_PSD_WORKER_VERSION ||
      !(request.native instanceof Uint8Array) || !request.native.byteLength || typeof request.expectedNativeId !== 'string' ||
      !request.expectedNativeId || request.expectedNativeId.length > 256 || typeof request.expectedSourceHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(request.expectedSourceHash))
    throw new SavedPsdError('invalid-native', 'The saved PSD request is invalid.');
  if (request.native.byteLength > budget.inputBytes) limit('The Native file exceeds the saved PSD input limit.');
  const sourceHash = await hashBytes(request.native);
  if (sourceHash !== request.expectedSourceHash) throw new SavedPsdError('invalid-native', 'The Native file SHA-256 has changed.');
  let summary: ReturnType<typeof inspectNative>, document: CelenneDocument;
  try { summary = inspectNative(request.native); }
  catch { throw new SavedPsdError('invalid-native', 'The saved data is not a supported Native v1 drawing.'); }
  if (summary.id !== request.expectedNativeId) throw new SavedPsdError('invalid-native', 'The Native document identity has changed.');
  if (summary.width > budget.axis || summary.height > budget.axis ||
      summary.width * summary.height > budget.pixels || summary.layerCount > budget.layers)
    limit('The Native document exceeds the saved PSD size or layer limit.');
  try { document = decodeNative(request.native).doc; }
  catch { throw new SavedPsdError('invalid-native', 'The saved Native document could not be decoded.'); }
  return { document, summary, sourceHash };
}

async function encodeDocument({ document, summary, sourceHash }: Awaited<ReturnType<typeof decodeRequest>>, budget: SavedNativePsdBudget, hashBytes: HashBytes): Promise<SavedNativePsdResult> {
  const { notices, denseBytes, compositeBytes } = prepareDocument(document, budget);
  // Include row encoding and metadata headroom; this is a capacity hint, not an output bound.
  const initialWriterBytes = Math.min(budget.outputBytes, denseBytes + compositeBytes + 8 * 1024 * 1024);
  const psd = exportPsd(document, { ...exportOptions, maximumOutputBytes: budget.outputBytes, initialWriterBytes });
  if (psd.byteLength > budget.outputBytes) limit('The encoded PSD exceeds the saved PSD output limit.');
  if (psd.byteLength < 26) throw new SavedPsdError('conversion-failed', 'The PSD exporter returned incomplete bytes.');
  const header = new DataView(psd.buffer, psd.byteOffset, psd.byteLength);
  if (header.getUint32(0) !== 0x38425053 || header.getUint16(4) !== 1 || header.getUint32(6) !== 0 ||
      header.getUint16(10) !== 0 || ![3, 4].includes(header.getUint16(12)) || header.getUint32(14) !== summary.height ||
      header.getUint32(18) !== summary.width || header.getUint16(22) !== 8 || header.getUint16(24) !== 3)
    throw new SavedPsdError('conversion-failed', 'The PSD header did not match the expected saved drawing.');
  return { ...packet, status: 'success', nativeId: summary.id, sourceHash, psdHash: await hashBytes(psd),
    width: summary.width, height: summary.height, psd, notices };
}

export function exportSavedNativePsd(request: SavedNativePsdRequest): Promise<SavedNativePsdResult> {
  return exportSavedNativePsdWithBudget(request, browserBudget, sha);
}

/** The fixed Node file entry supplies its separately reviewed process budget. */
export function exportSavedNativePsdWithBudget(request: SavedNativePsdRequest, budget: SavedNativePsdBudget, hashBytes: HashBytes): Promise<SavedNativePsdResult> {
  // Keep the transferred Native input out of the export phase's promise closures.
  return decodeRequest(request, budget, hashBytes).then(decoded => encodeDocument(decoded, budget, hashBytes)).catch(error => {
    if (error instanceof PsdOutputSizeLimitError) return { ...packet, status: 'error', code: 'limit', detail: error.message };
    if (error instanceof SavedPsdError) return { ...packet, status: 'error', code: error.code,
      detail: error.message, ...(error.layerName === undefined ? {} : { layerName: error.layerName }) };
    return { ...packet, status: 'error', code: 'conversion-failed', detail: 'The saved PSD conversion failed.' };
  });
}
