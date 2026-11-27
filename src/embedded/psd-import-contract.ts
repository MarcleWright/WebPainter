export const PSD_IMPORT_WORKER_VERSION = 1 as const;
export const PSD_IMPORT_TIMEOUT_MS = 75_000;
export const PSD_IMPORT_MAX_INPUT_BYTES = 128 * 1024 * 1024;
export const PSD_IMPORT_MAX_NATIVE_BYTES = 80 * 1024 * 1024;

export type PsdImportNotice = 'flat-composite' | 'preview-omitted' | 'source-metadata-omitted' | 'compatibility-resources-omitted';
export type PsdImportErrorCode = 'invalid-psd' | 'limit' | 'unsupported' | 'conversion-failed';
export type PsdImportRequest = { kind: 'psd-import'; version: typeof PSD_IMPORT_WORKER_VERSION; psd: Uint8Array };
export type PsdImportWorkerResult = {
  kind: 'psd-import-result';
  version: typeof PSD_IMPORT_WORKER_VERSION;
} & (
  | { status: 'success'; native: Uint8Array; nativeId: string; width: number; height: number; sourceHash: string; nativeHash: string; notices: PsdImportNotice[] }
  | { status: 'error'; code: PsdImportErrorCode; detail: string; layerName?: string }
);
