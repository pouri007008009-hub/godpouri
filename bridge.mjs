// این کد مال گادپوریه — پل محلی برای فایل‌هایی که روی ویندوز اجازه گرفته‌اند.
import assert from 'node:assert/strict';
import { mkdir, open, lstat, realpath, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { discoverWindowsDesktop, loadWindowsRoots, handleLocalDesktopJob } from './desktop-local.mjs';

const FIXTURE = new URL('./.proof-fixture/demo-settings.txt', import.meta.url);
const ROOTS_CONFIG = new URL('./project-roots.local.json', import.meta.url);
const themes = new Set(['light', 'dark']);

// گادپوری: هر نصب به سایت خودِ همان کاربر وصل است و کلیدها فقط به آن میزبان می‌روند.
export function siteOrigin(value) {
  let url;
  try { url = typeof value === 'string' && new URL(value.trim()); } catch { /* خطای سادهٔ پایین کافی است. */ }
  if (!url || url.protocol !== 'https:' || !/^[a-z0-9][a-z0-9.-]*\.chatgpt\.site$/.test(url.hostname) ||
      url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Enter the HTTPS address of your private ChatGPT Site');
  }
  return url.origin;
}

async function checkPath(path, directory) {
  const info = await lstat(path);
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile())) {
    throw new Error('Unsafe local demo path');
  }
  const actual = await realpath(path);
  const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
  if (normalize(actual) !== normalize(fileURLToPath(path).replace(/[\\/]$/, ''))) {
    throw new Error('The local demo path has moved');
  }
}

export async function applyApprovedFixture(file, job) {
  if (!file.pathname.endsWith('/demo-settings.txt') || !/^[a-f0-9-]{36}$/.test(job?.id ?? '') ||
      !themes.has(job.before) || !themes.has(job.after) || job.before === job.after ||
      !Number.isSafeInteger(job.approvedAt) || job.approvedAt <= 0) {
    throw new Error('Invalid approved demo job');
  }
  const parent = new URL('.', file);
  const scratch = new URL('.fixture-' + randomUUID(), parent);
  const before = 'theme=' + job.before + '\n';
  const after = 'theme=' + job.after + '\n';
  await checkPath(parent, true);
  await checkPath(file, false);
  if (await readFile(file, 'utf8') !== before) throw new Error('The local fixture no longer matches the approved preview');
  try {
    await writeFile(scratch, after, { flag: 'wx', mode: 0o600 });
    await checkPath(parent, true);
    await checkPath(file, false);
    if (await readFile(file, 'utf8') !== before) throw new Error('The local fixture changed before writing');
    await rename(scratch, file);
  } finally {
    await rm(scratch, { force: true });
  }
  await checkPath(file, false);
  const readback = await readFile(file, 'utf8');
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
        resolve(JSON.parse(value.split(/\r?\n|\r/)[0]));
      } catch {
        reject(new Error('Invalid private configuration'));
      }
    }
    function onData(chunk) {
      value += chunk;
      if (value.includes('\u0003') || value.length > 4096) finish(new Error('Private input cancelled'));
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
  const parent = new URL('.', FIXTURE);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await checkPath(parent, true);
  try {
    const handle = await open(FIXTURE, 'wx', 0o600);
    try { await handle.writeFile('theme=light\n'); } finally { await handle.close(); }
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  await checkPath(FIXTURE, false);

  const headers = { 'x-demo-bridge': config.bridgeKey, 'OAI-Sites-Authorization': 'Bearer ' + config.siteToken };
  const roots = await loadWindowsRoots(config.includeDesktop === false ? null : await discoverWindowsDesktop(), ROOTS_CONFIG);
  async function call(route, method, body) {
    const response = await fetch(new URL(route, origin), {
      method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
      redirect: 'error', signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw Object.assign(new Error('Bridge returned HTTP ' + response.status), { status: response.status });
    return response.json();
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
  // یادداشت گادپوری: خرابی شبکه بعد از نوشتن نباید همان تغییر را دوباره اجرا کند.
  const desktopReceipts = new Map();
  let demoCheck = 0;
  while (true) {
    try {
      const inbox = await call('/desktop-bridge', 'GET');
      for (const job of inbox.jobs) {
        if (job.until && job.until <= Date.now()) continue;
        let result = desktopReceipts.get(job.id);
        if (!result) {
          try {
            result = await handleLocalDesktopJob(roots, job);
          } catch (error) {
            const clean = error.code ? 'Windows could not open that project path.' : error.message;
            result = { error: clean.slice(0, 200) };
          }
          desktopReceipts.set(job.id, result);
        }
        const receipt = await sendDesktopReceipt(job, result);
        if (receipt?.ok) console.log('Windows ' + job.kind + (result.error ? ' was refused' : ' readback sent'));
      }
      const current = new Set(inbox.jobs.map(job => job.id));
      for (const id of desktopReceipts.keys()) if (!current.has(id)) desktopReceipts.delete(id);
      if (Date.now() >= demoCheck) {
        demoCheck = Date.now() + 6000;
        const state = await call('/bridge', 'GET');
        if (state.pending) {
          const readback = await applyApprovedFixture(FIXTURE, state.pending);
          const receipt = await call('/bridge', 'POST', { id: state.pending.id, revision: state.revision, verification: [readback] });
          assert.equal(receipt?.ok, true);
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

}

if (process.env.CHAT_APPROVAL_DEMO_RUN === '1') {
  run().catch(error => { console.error(error.message); process.exitCode = 1; });
}
