import { convertPsdToNative } from './psd-import';
import type { PsdImportRequest } from './psd-import-contract';

self.onmessage = (event: MessageEvent<PsdImportRequest>) => {
  self.onmessage = null;
  void convertPsdToNative(event.data).then(result => {
    self.postMessage(result, { transfer: result.status === 'success' ? [result.native.buffer as ArrayBuffer] : [] });
  }).finally(() => self.close());
};
