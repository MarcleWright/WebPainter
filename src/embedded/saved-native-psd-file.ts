import { createHash } from 'node:crypto';
import { lstat, open, unlink, type FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { SAVED_NATIVE_PSD_WORKER_VERSION, type SavedNativePsdErrorCode } from './saved-native-psd-contract';
import { exportSavedNativePsdWithBudget } from './saved-native-psd';
import {
  SAVED_NATIVE_PSD_FILE_BUDGET, SAVED_NATIVE_PSD_FILE_MAX_RECEIPT_BYTES, SAVED_NATIVE_PSD_FILE_VERSION,
  type SavedNativePsdFileReceipt,
} from './saved-native-psd-file-contract';

const tag = { kind: 'saved-native-psd-file-result', version: SAVED_NATIVE_PSD_FILE_VERSION } as const;
const fileChunk = 256 * 1024;
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

class FileJobError extends Error {
  constructor(readonly code: SavedNativePsdErrorCode, message: string) { super(message); }
}

function argumentsForJob(args: string[]) {
  const [inputFlag, input, outputFlag, output, idFlag, nativeId, hashFlag, sourceHash] = args;
  if (args.length !== 8 || inputFlag !== '--input' || outputFlag !== '--output' || idFlag !== '--native-id' || hashFlag !== '--source-sha256' ||
      !input || !output || !isAbsolute(input) || !isAbsolute(output) || input === output || !nativeId || nativeId.length > 256 ||
      !sourceHash || !/^[0-9a-f]{64}$/.test(sourceHash)) {
    throw new FileJobError('invalid-native', 'Expected --input ABS --output ABS --native-id ID --source-sha256 SHA256.');
  }
  return { input, output, nativeId, sourceHash };
}

async function readSnapshot(path: string): Promise<Uint8Array> {
  let handle: FileHandle | undefined;
  try {
    const declared = await lstat(path);
    if (!declared.isFile()) throw new FileJobError('invalid-native', 'The Native snapshot must be a regular file.');
    handle = await open(path, 'r');
    const { size, dev, ino } = await handle.stat();
    if (dev !== declared.dev || ino !== declared.ino || !size) throw new FileJobError('invalid-native', 'The Native snapshot could not be opened unchanged.');
    if (size > SAVED_NATIVE_PSD_FILE_BUDGET.inputBytes) throw new FileJobError('limit', 'The Native file exceeds the saved PSD input limit.');
    const bytes = new Uint8Array(size);
    for (let position = 0; position < size;) {
      const { bytesRead } = await handle.read(bytes, position, Math.min(fileChunk, size - position), position);
      if (!bytesRead) throw new FileJobError('invalid-native', 'The Native file size changed during its bounded read.');
      position += bytesRead;
    }
    if ((await handle.read(new Uint8Array(1), 0, 1, size)).bytesRead)
      throw new FileJobError('invalid-native', 'The Native file size changed during its bounded read.');
    return bytes;
  } catch (error) {
    if (error instanceof FileJobError) throw error;
    throw new FileJobError('invalid-native', 'The Native snapshot could not be read.');
  } finally {
    await handle?.close();
  }
}

async function writePrivateOutput(path: string, bytes: Uint8Array) {
  let owned = false;
  try {
    if (!(await lstat(dirname(path))).isDirectory()) throw new Error('Output directory is unavailable.');
    const file = await open(path, 'wx', 0o600);
    owned = true;
    try {
      for (let position = 0; position < bytes.byteLength;) {
        const { bytesWritten } = await file.write(bytes, position, Math.min(fileChunk, bytes.byteLength - position), position);
        if (!bytesWritten) throw new Error('Output could not be written.');
        position += bytesWritten;
      }
      if ((await file.stat()).size !== bytes.byteLength) throw new Error('Output file length changed.');
      await file.sync();
    } finally {
      await file.close();
    }
  } catch {
    if (owned) await unlink(path).catch(() => undefined);
    throw new FileJobError('conversion-failed', 'The private PSD output could not be written.');
  }
}

async function run(): Promise<string> {
  const { input, output, nativeId, sourceHash } = argumentsForJob(process.argv.slice(2));
  const result = await exportSavedNativePsdWithBudget({
    kind: 'saved-native-psd', version: SAVED_NATIVE_PSD_WORKER_VERSION,
    native: await readSnapshot(input), expectedNativeId: nativeId, expectedSourceHash: sourceHash,
  }, SAVED_NATIVE_PSD_FILE_BUDGET, sha256);
  if (result.status === 'error') return serializeReceipt({ ...result, ...tag });
  const receipt = serializeReceipt({
    ...tag, status: 'success', nativeId: result.nativeId, sourceHash: result.sourceHash, psdHash: result.psdHash,
    width: result.width, height: result.height, bytes: result.psd.byteLength, notices: result.notices,
  });
  await writePrivateOutput(output, result.psd);
  return receipt;
}

function serializeReceipt(receipt: SavedNativePsdFileReceipt) {
  const json = JSON.stringify(receipt) + '\n';
  if (Buffer.byteLength(json) > SAVED_NATIVE_PSD_FILE_MAX_RECEIPT_BYTES)
    throw new FileJobError('limit', 'The saved PSD compatibility receipt exceeds its limit.');
  if (receipt.status === 'error') process.exitCode = 1;
  return json;
}

try {
  process.stdout.write(await run());
} catch (error) {
  const { code, message } = error instanceof FileJobError ? error : new FileJobError('conversion-failed', 'The saved PSD process failed.');
  process.stdout.write(serializeReceipt({ ...tag, status: 'error', code, detail: message }));
}
