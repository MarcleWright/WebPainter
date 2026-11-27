import type { PsdImportErrorCode } from './psd-import-contract';

export class PsdImportError extends Error {
  constructor(readonly code: PsdImportErrorCode, message: string, readonly layerName?: string) { super(message); }
}

export function requirePsd(condition: unknown, message: string, code: PsdImportErrorCode = 'invalid-psd', layerName?: string): asserts condition {
  if (!condition) throw new PsdImportError(code, message, layerName);
}
