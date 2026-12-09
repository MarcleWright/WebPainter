import { installAccessPolicy } from '../../src/app/access';
import { captureCheckpoint } from '../../src/app/checkpoint';
import { editor } from '../../src/app/editor';
import { CelenneDocument } from '../../src/document/document';
import { createPixelLayer } from '../../src/document/layerFactory';
import { TiledRaster } from '../../src/image-engine/tiledRaster';
import { flattenToPixels } from '../../src/rendering/flatten';

if (!import.meta.env.DEV) throw Error('Development browser probe only');

// Only the isolated probe page exposes this partial-open path. Other editing and output
// commands remain out of the A1 experiment while a layer is uninitialized.
const supported = new Set([
  'tool:brush', 'panel:layers', 'panel:history', 'action:layer.toggleVisibility',
  'action:edit.undo', 'action:edit.redo', 'paint:solid',
]);
installAccessPolicy(entry => ({ visible: supported.has(entry), enabled: supported.has(entry) }));
const info = { width: 384, height: 256, resolution: 72, colorMode: 'rgb', bitDepth: 8 } as const;
const contents = new Uint8ClampedArray(48 * 48 * 4);
for (let i = 0; i < contents.length; i += 4) contents.set([22, 95, 200, 255], i);
const original = TiledRaster.fromPixels(48, 48, 4, 8, contents);
const originalBounds = { x: 0, y: 0, w: 48, h: 48 };
const hash = async (bytes: Uint8ClampedArray) => Array.from(
  new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))),
  value => value.toString(16).padStart(2, '0'),
).join('');

function open() {
  const doc = new CelenneDocument('A1 partial source fixture', info);
  const hidden = createPixelLayer('Deferred original pixels', 8);
  hidden.x = 30;
  hidden.y = 35;
  hidden.visible = false;
  const ink = createPixelLayer('Live paint layer', 8);
  doc.insertLayer(createPixelLayer('Other visible layer', 8));
  doc.insertLayer(hidden);
  doc.insertLayer(ink);
  const session = editor.addDocument(doc);
  editor.setTool('brush');
  editor.setForeground({ r: 1, g: 0, b: 1 });
  const readers: Array<{ aborted: boolean; resolve: (mode: 'ok' | 'wrong' | 'failed') => void }> = [];
  session.deferRasters('fixture-r5', [hidden.id], (source, signal) => new Promise((resolve, reject) => {
    const read: (typeof readers)[number] = {
      aborted: signal.aborted,
      resolve(mode) {
        if (mode === 'failed') reject(Error('The test source is temporarily unavailable'));
        else resolve({ ...source, revision: mode === 'wrong' ? 'fixture-r6' : source.revision, raster: original });
      },
    };
    // Deliberately allows late successful responses even after abort for stale-result coverage.
    signal.addEventListener('abort', () => { read.aborted = true; }, { once: true });
    readers.push(read);
  }));
  return { session, doc, hidden, ink, readers };
}

type Fixture = ReturnType<typeof open>;
const fixtures: Fixture[] = [];
const fixture = (index: number) => fixtures[index];

Object.assign(window, { deferredRasterProbe: {
  open() { return fixtures.push(open()) - 1; },
  point(index: number, x: number, y: number) { return fixture(index).session.view.docToScreen(x, y); },
  reads(index: number) { return fixture(index).readers.map(reader => ({ aborted: reader.aborted })); },
  settle(index: number, request: number, mode: 'ok' | 'wrong' | 'failed') {
    fixture(index).readers[request].resolve(mode);
  },
  prefetch(index: number) {
    const { session, hidden } = fixture(index);
    return session.requestDeferredRaster(hidden.id);
  },
  remove(index: number) { editor.removeSession(fixture(index).session.id); },
  active(index: number) { return editor.activate(fixture(index).session.id); },
  undo(index: number) { return fixture(index).session.history.undo(); },
  redo(index: number) { return fixture(index).session.history.redo(); },
  canCapture(index: number) { return !!captureCheckpoint(fixture(index).session); },
  tryNamedSnapshot(index: number) {
    try { fixture(index).session.history.createSnapshot(); return true; }
    catch { return false; }
  },
  selectHidden(index: number) {
    const { session, hidden } = fixture(index);
    return session.setActive(hidden.id);
  },
  async state(index: number) {
    const { session, doc, hidden, ink } = fixture(index);
    const visible = flattenToPixels(doc).data as Uint8ClampedArray;
    const expected = new Uint8Array(visible.length);
    const inkPixels = ink.raster.readPixels(doc.bounds) as Uint8ClampedArray;
    if (hidden.visible) {
      for (let y = 0; y < 48; y++) {
        expected.set(contents.subarray(y * 48 * 4, (y + 1) * 48 * 4), ((y + hidden.y) * doc.width + hidden.x) * 4);
      }
    }
    for (let i = 0; i < expected.length; i += 4) if (inkPixels[i + 3]) expected.set(inkPixels.subarray(i, i + 4), i);
    return {
      active: editor.active === session, sameDoc: session.doc === doc,
      sameLayer: doc.getLayer(hidden.id) === hidden, layerId: hidden.id, docId: doc.id, sessionId: session.id,
      activeLayerId: session.activeLayerId, inkLayerId: ink.id, pendingLayerSelected: session.selectedIds.has(hidden.id),
      selectedLayers: session.selectedIds.size, namedSnapshots: session.history.snapshots.length,
      history: session.history.current.id, label: session.history.current.label,
      pending: session.hasDeferredRaster(hidden.id), dirty: session.modified, visible: hidden.visible,
      hiddenTiles: hidden.raster.tiles.size, inkTiles: ink.raster.tiles.size,
      hiddenSha: await hash(hidden.raster.readPixels(originalBounds) as Uint8ClampedArray),
      inkSha: await hash(inkPixels), compositeSha: await hash(visible),
      compositeMatch: visible.every((value, i) => value === expected[i]),
      sourceSha: await hash(contents),
    };
  },
} });
