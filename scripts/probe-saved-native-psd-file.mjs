import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { copyFile, mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({ options: {
  bundle: { type: 'string' }, input: { type: 'string' }, output: { type: 'string' }, electron: { type: 'string' },
} });
assert(args.bundle && args.input && args.output, 'Use --bundle DIR --input DIR --output NEW_DIR [--electron EXE].');
const bundle = resolve(args.bundle), inputs = resolve(args.input), output = resolve(args.output);
const expectedEntry = 'saved-native-psd-node-v1.mjs';
const maximumReceipt = 4 * 1024 * 1024;
const limitWindows = 2.5 * 1024 ** 3;
const timeout = 90_000;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const manifest = JSON.parse(await readFile(join(bundle, 'manifest.json'), 'utf8'));
assert.deepEqual(manifest.savedNativePsdBackend, { version: 1, path: expectedEntry });
assert.equal(digest(JSON.stringify(manifest.files)), manifest.bundleHash);
const paths = new Set();
for (const entry of manifest.files) {
  assert(!paths.has(entry.path) && entry.path.split('/').every(part => part && part !== '.' && part !== '..' && !part.includes('\\') && !part.includes(':')));
  paths.add(entry.path);
  const bytes = await readFile(join(bundle, entry.path));
  assert.equal(bytes.length, entry.bytes, entry.path);
  assert.equal(digest(bytes), entry.sha256, entry.path);
}
const entryRecord = manifest.files.find(item => item.path === expectedEntry);
assert(entryRecord);
const samples = JSON.parse(await readFile(join(inputs, 'samples.json'), 'utf8'));
await mkdir(output, { mode: 0o700 });
const executableDir = join(output, 'verified executable');
await mkdir(executableDir, { mode: 0o700 });
const entry = join(executableDir, expectedEntry);
await copyFile(join(bundle, expectedEntry), entry);
assert.equal(digest(await readFile(entry)), entryRecord.sha256);

// Evidence-only guard. It records the actual Node/Electron process and blocks
// standard network/runtime-module entry points, including CJS require through
// registerHooks. The Linux run additionally has a Docker network-none boundary.
const preload = join(executableDir, 'offline-probe.mjs');
await writeFile(preload, `
import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';
const forbidden = /^(?:node:)?(?:http|https|http2|net|tls|dns|dgram|child_process|worker_threads)(?:\\/|$)/;
const denied = () => { throw new Error('Offline process probe denied external IO'); };
registerHooks({ resolve(name, context, next) {
  if (forbidden.test(name) || name === 'undici') return denied();
  return next(name, context);
} });
globalThis.fetch = denied;
globalThis.WebSocket = denied;
if (typeof document !== 'undefined' || typeof window !== 'undefined' || typeof OffscreenCanvas !== 'undefined')
  throw new Error('Unexpected renderer environment');
process.once('exit', code => writeFileSync(process.env.WP_PSD_PROBE_METRICS, JSON.stringify({
  code, platform: process.platform, node: process.versions.node, electron: process.versions.electron ?? null,
  maxRssKiB: process.resourceUsage().maxRSS,
})));
`, { flag: 'wx', mode: 0o600 });

const binary = args.electron ? resolve(args.electron) : process.execPath;
const platform = process.platform;
const cleanEnv = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG'].flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
const report = {
  platform, hostNode: process.versions.node, electronNodeMode: Boolean(args.electron),
  executable: binary, bundleHash: manifest.bundleHash, sourceHash: manifest.sourceHash,
  entry: entryRecord, shellThrottle: { maximumSeconds: 90, windowsSampledBytes: limitWindows },
  mountedMemoryMax: platform === 'linux' ? readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim() : null,
  networkInterfaces: platform === 'linux' ? readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2).map(line => line.split(':')[0].trim()).filter(Boolean) : null,
  cases: [],
};
const readSize = path => { try { return statSync(path).size; } catch (error) { if (error.code !== 'ENOENT') throw error; return 0; } };
const relativeTime = started => Math.round((performance.now() - started) * 10) / 10;

async function verifyPsd(path, sample, receipt) {
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(26);
    assert.equal((await file.read(header, 0, 26, 0)).bytesRead, 26);
    assert.equal(header.toString('ascii', 0, 4), '8BPS');
    assert.equal(header.readUInt16BE(4), 1);
    assert.equal(header.readUInt32BE(14), sample.height);
    assert.equal(header.readUInt32BE(18), sample.width);
    assert.equal(header.readUInt16BE(22), 8);
    assert.equal(header.readUInt16BE(24), 3);
    assert.equal((await file.stat()).size, receipt.bytes);
  } finally { await file.close(); }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  assert.equal(hash.digest('hex'), receipt.psdHash);
}

async function run(label, sampleName, expected, overrides = {}) {
  const sample = samples[sampleName];
  const metrics = join(output, label + '-process.json');
  const finalPath = join(output, label + '.psd.part');
  const options = ['--import', pathToFileURL(preload).href, entry, '--input', join(inputs, sampleName + '.wpnative'), '--output', finalPath,
    '--native-id', overrides.nativeId ?? sample.nativeId, '--source-sha256', overrides.sourceHash ?? sample.sourceHash];
  if (expected === 'occupied') await writeFile(finalPath, 'existing caller output', { flag: 'wx' });
  assert.equal(digest(await readFile(entry)), entryRecord.sha256, 'Actual launch entry changed.');
  const started = performance.now();
  const child = spawn(binary, options, { cwd: executableDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...cleanEnv, ...(args.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}), WP_PSD_PROBE_METRICS: metrics } });
  const closed = once(child, 'close');
  let peakSampledBytes = 0, readingBuffer = '', stdout = '', stderr = '', killed = '', partialBytes = 0, partialAtMs = null, fault;
  const fail = reason => { if (!killed && child.exitCode === null) { killed = reason; child.kill('SIGKILL'); } };
  let monitor;
  if (platform === 'win32') {
    monitor = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
      $p = Get-Process -Id ([int]$env:WP_PSD_MONITOR_PID) -ErrorAction SilentlyContinue
      if ($null -eq $p) { exit }
      while (-not $p.HasExited) {
        $p.Refresh()
        [Console]::WriteLine($p.PeakWorkingSet64)
        Start-Sleep -Milliseconds 35
      }
    `], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...cleanEnv, WP_PSD_MONITOR_PID: String(child.pid) } });
    monitor.on('error', () => fail('monitor-unavailable'));
    monitor.stdout.setEncoding('utf8').on('data', chunk => {
      readingBuffer += chunk;
      const rows = readingBuffer.split('\n');
      readingBuffer = rows.pop() ?? '';
      for (const row of rows) {
        peakSampledBytes = Math.max(peakSampledBytes, Number(row.trim()) || 0);
        if (peakSampledBytes >= limitWindows) fail('windows-rss');
      }
    });
  }
  child.stdout.setEncoding('utf8').on('data', chunk => {
    stdout += chunk;
    if (Buffer.byteLength(stdout) > maximumReceipt) fail('oversize-receipt');
  });
  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr += chunk;
    if (Buffer.byteLength(stderr) > maximumReceipt) fail('oversize-stderr');
  });
  const deadline = setTimeout(() => fail('deadline'), timeout);
  const poll = setInterval(() => {
    if (platform === 'linux' && child.pid) {
      try {
        const status = readFileSync(`/proc/${child.pid}/status`, 'utf8');
        peakSampledBytes = Math.max(peakSampledBytes, Number(/^VmHWM:\s+(\d+)\s+kB/m.exec(status)?.[1] ?? 0) * 1024);
      } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ESRCH') fail('monitor-unavailable'); }
    }
    if ((expected === 'cancel' || expected === 'timeout') && !partialBytes) {
      const size = readSize(finalPath);
      if (size > 0 && size < overrides.fullBytes) {
        partialBytes = size;
        partialAtMs = relativeTime(started);
        if (expected === 'cancel') fail('cancel');
        else fault = setTimeout(() => fail('deadline-injected-at-partial'), 8);
      }
    }
  }, 8);
  let code, signal;
  try { [code, signal] = await closed; }
  finally { clearTimeout(deadline); clearTimeout(fault); clearInterval(poll); monitor?.kill(); }
  const elapsedMs = relativeTime(started);
  const proc = existsSync(metrics) ? JSON.parse(await readFile(metrics, 'utf8')) : null;
  const observation = { label, elapsedMs, code, signal, killed: killed || null, peakSampledBytes, process: proc, stdoutBytes: Buffer.byteLength(stdout), stderr, outputBytes: readSize(finalPath) };
  console.log(JSON.stringify(observation));
  if (expected === 'cancel' || expected === 'timeout') {
    assert(partialBytes > 0 && partialBytes < overrides.fullBytes);
    assert.equal(killed, expected === 'cancel' ? 'cancel' : 'deadline-injected-at-partial');
    assert(observation.outputBytes > 0 && observation.outputBytes < overrides.fullBytes);
    assert.equal(stdout, '');
    await unlink(finalPath);
    assert(!existsSync(finalPath));
    report.cases.push({ ...observation, partialAtMs, partialBytes, removedAfterClose: true });
    return observation;
  }
  assert.equal(stderr, '');
  assert(proc && proc.platform === platform && proc.code === code);
  if (args.electron) assert(proc.electron, 'Expected Electron Node mode');
  else assert.equal(proc.electron, null);
  const receipt = JSON.parse(stdout);
  assert.equal(receipt.kind, 'saved-native-psd-file-result');
  assert.equal(receipt.version, 1);
  if (expected === 'success') {
    assert.equal(code, 0);
    assert.equal(receipt.status, 'success');
    assert(!('psd' in receipt));
    assert.equal(receipt.nativeId, sample.nativeId);
    assert.equal(receipt.sourceHash, sample.sourceHash);
    assert.equal(receipt.width, sample.width);
    assert.equal(receipt.height, sample.height);
    await verifyPsd(finalPath, sample, receipt);
  } else {
    assert.notEqual(code, 0);
    assert.equal(receipt.status, 'error');
    assert.equal(receipt.code, expected === 'occupied' ? 'conversion-failed' : expected);
    if (expected === 'occupied') assert.equal(await readFile(finalPath, 'utf8'), 'existing caller output');
    else assert(!existsSync(finalPath));
  }
  report.cases.push({ ...observation, receipt });
  return receipt;
}

try {
  const layered = await run('legacy-layered', 'legacy-layered', 'success');
  assert.deepEqual(layered.notices.map(item => item.code).sort(), ['live-line-custom', 'text-composer', 'text-missing-font', 'text-opentype', 'text-optical-margins', 'text-variable-axis']);
  await run('legacy-blank', 'legacy-blank', 'success');
  for (const name of ['input-limit', 'pixel-limit', 'axis-limit', 'layer-limit', 'dense-limit']) await run(name, name, 'limit');
  await run('wrong-hash', 'legacy-layered', 'invalid-native', { sourceHash: '0'.repeat(64) });
  await run('wrong-id', 'legacy-layered', 'invalid-native', { nativeId: 'other-document' });
  await run('existing-output', 'legacy-layered', 'occupied');
  const high = await run('high-entropy', 'high-entropy', 'success');
  assert(high.width * high.height > 4096 ** 2 && high.bytes > 144 * 1024 ** 2 && high.bytes <= 320 * 1024 ** 2);
  await run('cancel-during-write', 'high-entropy', 'cancel', { fullBytes: high.bytes });
  await run('deadline-during-write', 'high-entropy', 'timeout', { fullBytes: high.bytes });
} catch (error) {
  report.failure = String(error);
  throw error;
} finally {
  if (platform === 'linux') report.containerPeakBytes = readFileSync('/sys/fs/cgroup/memory.peak', 'utf8').trim();
  await writeFile(join(output, 'receipt.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
}
