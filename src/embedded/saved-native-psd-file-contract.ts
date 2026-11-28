import type { SavedNativePsdErrorCode, SavedNativePsdNotice } from './saved-native-psd-contract';
import type { SavedNativePsdBudget } from './saved-native-psd';

export const SAVED_NATIVE_PSD_FILE_VERSION = 1 as const;
export const SAVED_NATIVE_PSD_FILE_PATH = 'saved-native-psd-node-v1.mjs';
export const SAVED_NATIVE_PSD_FILE_TIMEOUT_MS = 90_000;
export const SAVED_NATIVE_PSD_FILE_MAX_RECEIPT_BYTES = 4 * 1024 * 1024;
export const SAVED_NATIVE_PSD_FILE_BUDGET = {
  inputBytes: 160 * 1024 * 1024, outputBytes: 320 * 1024 * 1024, denseBytes: 160 * 1024 * 1024,
  axis: 8192, pixels: 25_165_824, layers: 16,
} as const satisfies SavedNativePsdBudget;

export type SavedNativePsdFileReceipt = { kind: 'saved-native-psd-file-result'; version: typeof SAVED_NATIVE_PSD_FILE_VERSION } & (
  | { status: 'success'; nativeId: string; sourceHash: string; psdHash: string; width: number; height: number; bytes: number; notices: SavedNativePsdNotice[] }
  | { status: 'error'; code: SavedNativePsdErrorCode; detail: string; layerName?: string }
);
