import type { CelenneDocument } from '../document/document';
import { defaultAdvanced } from '../document/layerFactory';
import { decodeNative, encodeNative, inspectNative } from '../document/native';
import { PsdFormatError } from '../psd/binary';
import { serializeContainer } from '../psd/container';
import { importPsd } from '../psd/import';
import { PSD_IMPORT_MAX_INPUT_BYTES, PSD_IMPORT_MAX_NATIVE_BYTES, PSD_IMPORT_WORKER_VERSION,
  type PsdImportRequest, type PsdImportWorkerResult } from './psd-import-contract';
import { PsdImportError, requirePsd } from './psd-import-errors';
import { preflightPsd, type LayerFacts } from './psd-import-structure';

const packet = { kind: 'psd-import-result', version: PSD_IMPORT_WORKER_VERSION } as const;

async function sha(bytes: Uint8Array) {
  requirePsd(bytes.buffer instanceof ArrayBuffer, 'Shared PSD buffers are unsupported.');
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
}

function dropUndefined(value: unknown) {
  if (!value || typeof value !== 'object' || ArrayBuffer.isView(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) delete (value as Record<string, unknown>)[key];
    else dropUndefined(entry);
  }
}

function prepareNative(doc: CelenneDocument, expected: LayerFacts[]) {
  const layers = doc.allLayers();
  requirePsd(!doc.channels.length && !doc.smartSources.size && !doc.patterns.size && !doc.paths.length && !doc.slices.length &&
    !doc.psd.rawGlobalBlocks?.length && !doc.psd.rawResources?.length &&
    (expected.length ? layers.length === expected.length : layers.length === 1 && layers[0].kind === 'pixel'),
    'The PSD mapper did not preserve the verified layer structure.', 'unsupported');
  const defaults = JSON.stringify(defaultAdvanced());
  for (let index = 0; index < layers.length; index++) {
    const layer = layers[index], facts = expected[index];
    requirePsd(!layer.metadata.unsupported.length && !layer.metadata.psd?.rawBlocks?.length && layer.effects === null &&
      JSON.stringify(layer.advanced) === defaults && (!facts || (layer.kind === facts.kind && layer.name === facts.name &&
      Boolean(layer.mask) === Boolean(facts.mask) && Boolean(layer.vectorMask) === Boolean(facts.vectorMask) &&
      (!facts.vectorMask || (layer.vectorMask!.enabled === facts.vectorMask.enabled &&
        layer.vectorMask!.linked === facts.vectorMask.linked && layer.vectorMask!.invert === facts.vectorMask.invert)))),
      'A verified PSD layer could not be preserved as editable Native data.', 'unsupported', layer.name);
    if (layer.kind === 'text') {
      requirePsd(!layer.psdPathText && !layer.text.path && !layer.text.warp && layer.text.orientation === 'horizontal' &&
        layer.usingPreservedPixels && layer.text.runs.length > 0,
        'The PSD text layer could not be preserved as ordinary editable text.', 'unsupported', layer.name);
      dropUndefined(layer.text);
    }
    if (layer.kind === 'adjustment') requirePsd(layer.adjustment.type === 'curves', 'An unsupported PSD adjustment was decoded.', 'unsupported', layer.name);
    delete layer.metadata.psd;
  }
  dropUndefined(doc.profile);
  dropUndefined(doc.metadata);
  doc.psd = {};
}

async function validateRequest(request: PsdImportRequest) {
  requirePsd(request && request.kind === 'psd-import' && request.version === PSD_IMPORT_WORKER_VERSION &&
    request.psd instanceof Uint8Array && request.psd.byteLength > 0, 'Invalid PSD import request.');
  requirePsd(request.psd.byteLength <= PSD_IMPORT_MAX_INPUT_BYTES, 'PSD input exceeds the import size limit.', 'limit');
  const sourceHash = await sha(request.psd);
  try {
    return { ...preflightPsd(request.psd), sourceHash };
  } catch (error) {
    if (error instanceof PsdFormatError || error instanceof RangeError || error instanceof TypeError)
      throw new PsdImportError('invalid-psd', 'A PSD section or encoded value is malformed or truncated.');
    throw error;
  }
}

function filterInput({ container, layers, notices, sourceHash, txt2 }: Awaited<ReturnType<typeof validateRequest>>) {
  // The source composite was checked in full. Layered imports pass only channel and metadata
  // bytes that the mapper is allowed to consume, and the strict mapper forbids a flat fallback.
  if (layers.length) {
    container.imageCompression = 0;
    container.imageData = new Uint8Array();
  }
  const filtered = serializeContainer(container, PSD_IMPORT_MAX_INPUT_BYTES);
  return { filtered, width: container.width, height: container.height, layers, notices, sourceHash, txt2 };
}

function mapNative({ filtered, width, height, layers, notices, sourceHash, txt2 }: ReturnType<typeof filterInput>) {
  const { doc, warnings, issues } = importPsd(filtered, 'Imported Photoshop drawing', { strictSavedDrawing: { layered: layers.length > 0, txt2 } });
  requirePsd(!warnings.length && !issues.length, 'The PSD contains a feature that could not be mapped safely.', 'unsupported', issues[0]?.layerName);
  prepareNative(doc, layers);
  return { doc, width, height, notices, sourceHash };
}

function encodeOutput({ doc, width, height, notices, sourceHash }: ReturnType<typeof mapNative>) {
  const native = encodeNative(doc);
  requirePsd(native.byteLength <= PSD_IMPORT_MAX_NATIVE_BYTES, 'The editable Native document exceeds the output size limit.', 'limit');
  const summary = inspectNative(native);
  const reloaded = decodeNative(native).doc;
  requirePsd(reloaded.id === doc.id && summary.id === doc.id && summary.width === width && summary.height === height &&
    summary.layerCount === doc.layerCount(), 'The encoded Native document does not match the imported drawing.', 'conversion-failed');
  return { native, summary, notices, sourceHash };
}

async function complete({ native, summary, notices, sourceHash }: ReturnType<typeof encodeOutput>): Promise<PsdImportWorkerResult> {
  return { ...packet, status: 'success', native, nativeId: summary.id, width: summary.width, height: summary.height,
    sourceHash, nativeHash: await sha(native), notices };
}

export function convertPsdToNative(request: PsdImportRequest): Promise<PsdImportWorkerResult> {
  return validateRequest(request).then(filterInput).then(mapNative).then(encodeOutput).then(complete).catch(error => {
    if (error instanceof PsdImportError) return { ...packet, status: 'error', code: error.code, detail: error.message,
      ...(error.layerName === undefined ? {} : { layerName: error.layerName }) };
    return { ...packet, status: 'error', code: 'conversion-failed', detail: 'The PSD could not be converted to an editable Native drawing.' };
  });
}
