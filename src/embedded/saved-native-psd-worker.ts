import { exportSavedNativePsd } from './saved-native-psd';
import type { SavedNativePsdRequest } from './saved-native-psd-contract';

self.onmessage = (event: MessageEvent<SavedNativePsdRequest>) => {
  self.onmessage = null;
  void exportSavedNativePsd(event.data).then(result => {
    self.postMessage(result, { transfer: result.status === 'success' ? [result.psd.buffer as ArrayBuffer] : [] });
  }).finally(() => self.close());
};
