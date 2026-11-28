import assert from 'node:assert/strict';
import { mkdir, open, lstat, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { discoverWindowsDesktop, loadWindowsRoots, handleLocalDesktopJob } from './desktop-local.mjs';
import { runWindowsScript } from './windows-native.mjs';
import { WindowsPathSession } from './windows-path.mjs';

const FIXTURE = new URL('./.proof-fixture/demo-settings.txt', import.meta.url);
const ROOTS_CONFIG = new URL('./project-roots.local.json', import.meta.url);
const themes = new Set(['light', 'dark']);
const chooser = new URL('./windows-actions.ps1', import.meta.url);

export async function readBridgeResponse(response, limit = 192 * 1024) {
  if (!response.body) throw new Error('Missing bridge response');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error('Bridge response is too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
}

export async function checkPairedSite(origin, siteToken, bridgeKey, fetchSite = fetch, slot = 'primary') {
  const challenge = randomUUID();
  const address = new URL('/bridge-handshake/windows', origin);
  address.searchParams.set('challenge', challenge);
  if (slot === 'personal') address.searchParams.set('pair', 'personal');
  const response = await fetchSite(address, {
    headers: { 'OAI-Sites-Authorization': 'Bearer ' + siteToken },
    redirect: 'error', signal: AbortSignal.timeout(10_000)
  });
  if (!response.ok) throw new Error('Windows pairing failed. Check the Site address and version.');
  const { proof } = await readBridgeResponse(response, 1024);
  const tag = slot === 'personal' ? 'windows-personal' : 'windows';
  const expected = createHmac('sha256', bridgeKey).update(['godpouri-pair', tag, origin, challenge].join('\n')).digest('base64url');
  if (typeof proof !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(proof) || !timingSafeEqual(Buffer.from(proof), Buffer.from(expected))) {
    throw new Error('This Site did not prove ownership of the Windows pairing key');
  }
}

async function runAttendedActions(call, enabled, paths, signal) {
  let receipt;
  while (!signal.aborted) {
    try {
      await paths.expire();
      if (!receipt) {
        const { job } = await call('/device-bridge/windows', 'GET');
        if (job && typeof job.id === 'string' && Number.isSafeInteger(job.until) && job.until > Date.now()) {
          let result = { status: 'cancelled' };
          if (job.category === 'path') {
            result = await paths.run(job);
          } else if (enabled) {
            try {
              result = await runWindowsScript(chooser, job, Math.max(1, Math.min(job.until - Date.now(), 300_000)), signal);
            } catch {
              result = { status: 'unknown' };
            }
          }
          receipt = { id: job.id, ...result };
        }
      }
      if (receipt) {
        await call('/device-bridge/windows', 'POST', receipt);
        receipt = undefined;
      }
    } catch (error) {
      if ([401, 403].includes(error.status)) throw error;
      if (error.status === 400 || error.status === 409) receipt = undefined;
    }
    await sleep(2000, undefined, { signal });
  }
}

export function siteOrigin(value) {
  const invalidAddress = 'Enter the HTTPS address of your private ChatGPT Site';
  if (typeof value !== 'string') throw new Error(invalidAddress);
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(invalidAddress);
  }
  if (url.protocol !== 'https:' || !/^[a-z0-9][a-z0-9.-]*\.chatgpt\.site$/.test(url.hostname) ||
      url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(invalidAddress);
  }
  return url.origin;
}

async function checkPath(path, directory) {
  const info = await lstat(path);
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1 || info.size > 64)) {
    throw new Error('Unsafe local demo path');
  }
  const actual = await realpath(path);
  const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
  if (normalize(actual) !== normalize(fileURLToPath(path).replace(/[\\/]$/, ''))) {
    throw new Error('The local demo path has moved');
  }
}

async function readFixture(file) {
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.size > 64n) throw new Error('Unsafe local demo file');
    const buffer = Buffer.alloc(65);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (BigInt(bytesRead) !== info.size) throw new Error('The demo file changed during reading');
    return { text: buffer.toString('utf8', 0, bytesRead), device: String(info.dev), inode: String(info.ino) };
  } finally { await handle.close(); }
}

export async function applyApprovedFixture(file, job) {
  if (!file.pathname.endsWith('/demo-settings.txt') || !/^[a-f0-9-]{36}$/.test(job?.id ?? '') ||
      !themes.has(job.before) || !themes.has(job.after) || job.before === job.after ||
      !Number.isSafeInteger(job.approvedAt) || job.approvedAt <= 0 || job.approvedAt + 15 * 60_000 <= Date.now()) {
    throw new Error('Invalid approved demo job');
  }
  const parent = new URL('.', file);
  const scratch = new URL('.fixture-' + randomUUID(), parent);
  const before = 'theme=' + job.before + '\n';
  const after = 'theme=' + job.after + '\n';
  await checkPath(parent, true);
  await checkPath(file, false);
  const current = await readFixture(file);
  if (current.text !== before) throw new Error('The local fixture no longer matches the approved preview');
  if (process.platform === 'win32') {
    const hash = text => createHash('sha256').update(text).digest('hex');
    const verified = await runWindowsScript(new URL('./windows-write.ps1', import.meta.url), {
      path: fileURLToPath(file), device: current.device, inode: current.inode,
      before: hash(before), after: hash(after), data: Buffer.from(after).toString('base64'), until: job.approvedAt + 15 * 60_000
    }, 60_000);
    if (verified.hash !== hash(after)) throw new Error('File readback differs from the approved value');
    return after;
  }
  try {
    await writeFile(scratch, after, { flag: 'wx', mode: 0o600 });
    await checkPath(parent, true);
    await checkPath(file, false);
    if ((await readFixture(file)).text !== before) throw new Error('The local fixture changed before writing');
    if (job.approvedAt + 15 * 60_000 <= Date.now()) throw new Error('Demo approval expired');
    await rename(scratch, file);
  } finally {
    await rm(scratch, { force: true });
  }
  await checkPath(file, false);
  const readback = (await readFixture(file)).text;
  if (readback !== after) throw new Error('File readback differs from the approved value');
  return readback;
}

function readPrivateConfig() {
  return new Promise((resolve, reject) => {
    const terminal = process.stdin.isTTY;
    let value = '';
    function finish(error) {
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      if (terminal) process.stdin.setRawMode(false);
      process.stdin.pause();
      if (error) return reject(error);
      try {
        // لانچر تنظیم‌ها رو توی یک خط می‌فرسته. خط بعدی دیگه جزو ورودی این نشست نیست.
        resolve(JSON.parse(value.split(/\r?\n|\r/)[0]));
      } catch {
        reject(new Error('Invalid private configuration'));
      }
    }
    function onData(chunk) {
      value += chunk;
      if (value.includes('\u0003') || value.length > 120_000) finish(new Error('Private input cancelled'));
      else if (/[\r\n]/.test(value)) finish();
    }
    const onEnd = () => finish();
    if (terminal) process.stdin.setRawMode(true);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.resume();
    console.log('Ready for private configuration via stdin (input hidden)');
  });
}

async function run() {
  const config = await readPrivateConfig();
  const origin = siteOrigin(config.siteOrigin);
  if (typeof config.bridgeKey !== 'string' || !/^[a-f0-9]{64}$/.test(config.bridgeKey)) throw new Error('Invalid bridge key');
  assert.ok(typeof config.siteToken === 'string' && /^[A-Za-z0-9_-]{20,160}$/.test(config.siteToken), 'Invalid Site access');
  if (config.includeDesktop !== undefined && typeof config.includeDesktop !== 'boolean') throw new Error('Invalid Desktop preference');
  const slot = config.keySlot === 'personal' ? 'personal' : 'primary';
  await checkPairedSite(origin, config.siteToken, config.bridgeKey, fetch, slot);
  const parent = new URL('.', FIXTURE);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await checkPath(parent, true);
  try {
    const handle = await open(FIXTURE, 'wx', 0o600);
    try {
      await handle.writeFile('theme=light\n');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  await checkPath(FIXTURE, false);

  const headers = {
    'x-demo-bridge': config.bridgeKey,
    'x-godpouri-session': randomUUID(),
    'x-godpouri-key-slot': slot,
    'x-godpouri-path-version': '2',
    'OAI-Sites-Authorization': 'Bearer ' + config.siteToken
  };
  const desktop = config.includeDesktop === true ? await discoverWindowsDesktop() : null;
  const roots = await loadWindowsRoots(desktop, ROOTS_CONFIG);
  const paths = await WindowsPathSession.open(config.pathGrants ?? []);
  async function call(route, method, body) {
    const response = await fetch(new URL(route, origin), {
      method,
      headers: body ? { ...headers, 'content-type': 'application/json' } : headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) throw Object.assign(new Error('Bridge returned HTTP ' + response.status), { status: response.status });
    return readBridgeResponse(response);
  }

  async function sendDesktopReceipt(job, data) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await call('/desktop-bridge', 'POST', { id: job.id, kind: job.kind, ...data });
      } catch (error) {
        if (error.status === 409) return null;
        if (attempt === 2 || error.status === 401) throw error;
        await sleep(500);
      }
    }
  }

  console.log('godpouri Windows bridge ready (' + [...roots.keys()].join(', ') + ')');
  // منتظر پنجرهٔ انتخاب فایل موندن نباید خواندن فایل‌های پروژه رو معطل کنه.
  const stopAttended = new AbortController();
  const stop = () => stopAttended.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const attended = runAttendedActions(call, config.allowDeviceActions === true, paths, stopAttended.signal);
  let attendedError;
  attended.catch(error => { attendedError = error; });
  // ممکنه فایل نوشته شده باشه و فقط ارسال رسید قطع بشه. تا وقتی درخواست توی صفه، جواب همین اجرا رو نگه دار.
  const desktopReceipts = new Map();
  let writeReceipt;
  let demoReceipt;
  let nextDemoPollAt = 0;
  try {
    while (!stopAttended.signal.aborted) {
      if (attendedError) throw attendedError;
      try {
        if (writeReceipt) {
          await sendDesktopReceipt(writeReceipt.job, writeReceipt.result);
          writeReceipt = undefined;
        }
        const inbox = await call('/desktop-bridge', 'GET');
        if (!Array.isArray(inbox.jobs) || inbox.jobs.length > 13) throw new Error('Invalid Windows batch');
        for (const job of inbox.jobs) {
          if (job.until && job.until <= Date.now()) continue;
          let result = desktopReceipts.get(job.id);
          if (!result) {
            try {
              if (job.kind === 'replace') {
                const decision = await runWindowsScript(chooser, { category: 'approval', root: job.root, path: job.path,
                  before: job.before, after: job.after, until: job.until }, Math.max(1, Math.min(job.until - Date.now(), 300_000)));
                if (decision.status !== 'done') throw new Error('The change was not confirmed on this PC');
              }
              result = await handleLocalDesktopJob(roots, job);
            } catch (error) {
              const clean = error.code ? 'Windows could not open that project path.' : error.message;
              result = { error: clean.slice(0, 200), ...(job.kind === 'replace' ? { uncertain: true } : {}) };
            }
            desktopReceipts.set(job.id, result);
          }
          if (job.kind === 'replace') writeReceipt = { job, result };
          const receipt = await sendDesktopReceipt(job, result);
          if (job.kind === 'replace') writeReceipt = undefined;
          if (receipt?.ok) console.log('Windows ' + job.kind + (result.error ? ' was refused' : ' readback sent'));
        }
        const pendingIds = new Set(inbox.jobs.map(job => job.id));
        for (const id of desktopReceipts.keys()) {
          if (!pendingIds.has(id)) desktopReceipts.delete(id);
        }
        if (Date.now() >= nextDemoPollAt) {
          nextDemoPollAt = Date.now() + 6000;
          if (!demoReceipt) {
            const state = await call('/bridge', 'GET');
            if (state.pending) {
              const readback = await applyApprovedFixture(FIXTURE, state.pending);
              demoReceipt = { id: state.pending.id, revision: state.revision, verification: [readback] };
            }
          }
          if (demoReceipt) {
            let receipt;
            try { receipt = await call('/bridge', 'POST', demoReceipt); }
            catch (error) {
              if (error.status === 400 || error.status === 409) demoReceipt = undefined;
              throw error;
            }
            assert.equal(receipt?.ok, true);
            demoReceipt = undefined;
            console.log('Demo file written and read back');
          }
        }
      } catch (error) {
        if ([401, 403].includes(error.status)) throw error;
        console.error('godpouri relay request did not complete; retrying');
        await sleep(1200);
      }
      await sleep(1050);
    }
  } finally {
    stopAttended.abort();
    await attended.catch(() => {});
    await call('/device-bridge/windows','DELETE').catch(() => {});
    await paths.close();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

if (process.env.CHAT_APPROVAL_DEMO_RUN === '1') {
  run().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
