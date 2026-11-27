/** Independent from the editor iframe's existing RPC and Native v1 format. */
export const SAVED_NATIVE_PSD_WORKER_VERSION = 1 as const;
export const SAVED_NATIVE_PSD_TIMEOUT_MS = 75_000;
export const SAVED_NATIVE_PSD_MAX_INPUT_BYTES = 80 * 1024 * 1024;
export const SAVED_NATIVE_PSD_MAX_OUTPUT_BYTES = 144 * 1024 * 1024;
export const SAVED_NATIVE_PSD_MAX_DENSE_BYTES = 72 * 1024 * 1024;
export const SAVED_NATIVE_PSD_MAX_AXIS = 8192;
export const SAVED_NATIVE_PSD_MAX_PIXELS = 4096 ** 2;
export const SAVED_NATIVE_PSD_MAX_LAYERS = 16;

export type SavedNativePsdTextNoticeCode =
  | 'text-opentype' | 'text-variable-axis' | 'text-composer' | 'text-optical-margins' | 'text-missing-font';
export type SavedNativePsdNotice = {
  code: 'live-line-custom' | SavedNativePsdTextNoticeCode;
  layerName: string;
  fonts?: string[];
};
export type SavedNativePsdRequest = {
  kind: 'saved-native-psd';
  version: typeof SAVED_NATIVE_PSD_WORKER_VERSION;
  native: Uint8Array;
  expectedNativeId: string;
  expectedSourceHash: string;
};
export type SavedNativePsdErrorCode = 'invalid-native' | 'limit' | 'unsupported' | 'conversion-failed';
export type SavedNativePsdResult = {
  kind: 'saved-native-psd-result';
  version: typeof SAVED_NATIVE_PSD_WORKER_VERSION;
} & (
  | { status: 'success'; nativeId: string; sourceHash: string; psdHash: string; width: number; height: number; psd: Uint8Array; notices: SavedNativePsdNotice[] }
  | { status: 'error'; code: SavedNativePsdErrorCode; detail: string; layerName?: string }
);
