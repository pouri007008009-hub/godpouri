import assert from 'node:assert/strict';
import { mkdtemp, realpath, readFile, writeFile, rm, rmdir, mkdir, link, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import site from './dist/server/index.js';
import { applyApprovedFixture, checkPairedSite, readBridgeResponse, siteOrigin } from './bridge.mjs';
import { handleLocalDesktopJob, loadWindowsRoots } from './desktop-local.mjs';
import { runWindowsScript } from './windows-native.mjs';
import { WindowsPathSession } from './windows-path.mjs';

const url = 'https://demo.example';
const owner = { 'oai-authenticated-user-id': 'u1', 'oai-authenticated-user-email': 'owner@example.test' };
const other = { 'oai-authenticated-user-id': 'u2', 'oai-authenticated-user-email': 'other@example.test' };
const session = '00000000-0000-4000-8000-000000000001';

function memoryBucket() {
  const entries = new Map();
  let revision = 0;
  return {
    entries,
    async get(key) {
      return entries.get(key) ?? null;
    },
    async put(key, content, options) {
      const existing = entries.get(key);
      if (options?.onlyIf?.get?.('if-none-match') === '*' && existing) return null;
      if (options?.onlyIf?.etagMatches && options.onlyIf.etagMatches !== existing?.etag) return null;
      const value = { etag: String(++revision), json: async () => JSON.parse(content) };
      entries.set(key, value);
      return value;
    },
    async delete(key) { entries.delete(key); },
    async list({ prefix, limit }) {
      const keys = [...entries.keys()].filter(key => key.startsWith(prefix)).slice(0, limit);
      return { objects: keys.map(key => ({ key })) };
    }
  };
}

function testSite() {
  const env = {
    APPROVAL_KEY: 'a'.repeat(64), BRIDGE_KEY: 'b'.repeat(64),
    OWNER_EMAIL: 'owner@example.test', SITE_ORIGIN: url, BUCKET: memoryBucket()
  };
  const send = (path, init) => site.fetch(new Request(path.startsWith('https:') ? path : url + path, init), env);
  const mcp = async (method, params, who = owner) => {
    const response = await send('/mcp', {
      method: 'POST', headers: { ...who, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  const tool = (name, args, who) => mcp('tools/call', { name, arguments: args }, who);
  const bridge = (method, content, key = env.BRIDGE_KEY) => send('/bridge', {
    method, headers: { 'x-demo-bridge': key, 'x-godpouri-session': session, 'content-type': 'application/json' }, body: content && JSON.stringify(content)
  });
  const open = review => send(review, { headers: owner });
  const form = async review => {
    const response = await open(review);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    const html = await response.text();
    assert.match(html, /تأیید و اعمال تغییر/);
    assert.match(html, /لغو پیشنهاد/);
    assert.match(html, /- theme=light\s+\+ theme=dark/);
    const cookie = response.headers.get('set-cookie').split(';')[0];
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)[1];
    return { cookie, csrf };
  };
  const decide = (review, { cookie, csrf }, decision, origin = url, who = owner) => send(review, {
    method: 'POST', headers: { ...who, origin, cookie, 'sec-fetch-site': 'same-origin', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf, decision })
  });
  const preview = async () => (await tool('preview_demo_file_change_text', { theme: 'dark' })).structuredContent.review_url;
  return { env, mcp, tool, bridge, open, form, decide, preview, send };
}

test('discovery is read-only and approve requires the owner and this page’s proof', async () => {
  const demo = testSite();
  const tools = (await demo.mcp('tools/list')).tools;
  assert.ok(tools.length > 1);
  assert.deepEqual(tools.filter(t => !t.annotations.readOnlyHint).map(t => t.name), ['request_device_file_action', 'request_device_app', 'write_device_path']);
  assert.equal((await demo.tool('apply_approved_demo_file_change', {})).isError, true);
  assert.equal((await demo.tool('read_demo_file', {}, other)).isError, true);
  const review = await demo.preview();
  assert.equal(await demo.env.BUCKET.get('test-file-state.json'), null);
  assert.equal((await demo.send(review, { headers: other })).status, 403);
  assert.equal((await demo.open(review.replace(/.$/, review.endsWith('z') ? 'a' : 'z'))).status, 403);
  const proof = await demo.form(review);
  assert.equal(await demo.env.BUCKET.get('test-file-state.json'), null);
  assert.equal((await demo.decide(review, proof, 'apply', 'https://foreign.example')).status, 403);
  assert.equal((await demo.decide(review, { ...proof, cookie: '' }, 'apply')).status, 403);
  assert.equal((await demo.decide(review, proof, 'apply', url, other)).status, 403);
  assert.equal(await demo.env.BUCKET.get('test-file-state.json'), null);
  assert.equal((await demo.bridge('GET', null, 'c'.repeat(64))).status, 401);
  assert.equal((await demo.decide(review, { ...proof, cookie: '' }, 'apply', 'null')).status, 403);
  assert.equal((await demo.decide(review, proof, 'cancel', 'null')).status, 200);
  const stored = await demo.env.BUCKET.get('test-file-state.json');
  const state = await stored.json();
  assert.equal(state.theme, 'light');
  assert.equal(state.pending, null);
  assert.equal((await demo.decide(review, proof, 'apply')).status, 409);
});

test('only the exact approved change can be written and acknowledged once', async () => {
  const demo = testSite();
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'godpouri-test-')));
  const fixture = pathToFileURL(join(folder, 'demo-settings.txt'));
  const review = await demo.preview();
  const proof = await demo.form(review);
  await writeFile(fixture, 'theme=light\n');
  try {
    // دو تب ممکنه همون پیشنهاد رو تأیید کنن. نتیجهٔ هر دو کلیک رو ببین، نه فقط وضعیت آخر فایل رو.
    const clicks = await Promise.all([demo.decide(review, proof, 'apply'), demo.decide(review, proof, 'apply')]);
    assert.deepEqual(clicks.map(r => r.status).sort(), [200, 409]);
    assert.equal(await readFile(fixture, 'utf8'), 'theme=light\n');
    const { pending, revision } = await (await demo.bridge('GET')).json();
    assert.equal((await demo.bridge('POST', { id: pending.id, revision, verification: ['theme=light\n'] })).status, 409);
    await writeFile(fixture, 'theme=local-edit\n');
    await assert.rejects(applyApprovedFixture(fixture, pending), /no longer matches/);
    assert.equal(await readFile(fixture, 'utf8'), 'theme=local-edit\n');
    await writeFile(fixture, 'theme=light\n');
    const readback = await applyApprovedFixture(fixture, pending);
    assert.equal(readback, 'theme=dark\n');
    await assert.rejects(applyApprovedFixture(fixture, pending), /no longer matches/);
    const receipt = { id: pending.id, revision, verification: [readback] };
    assert.equal((await demo.bridge('POST', receipt)).status, 200);
    assert.equal((await demo.bridge('POST', receipt)).status, 200);
    assert.equal((await demo.bridge('POST', { ...receipt, revision: revision - 1 })).status, 400);
    assert.deepEqual((await demo.tool('read_demo_file', {})).structuredContent, { file: 'demo-settings.txt', confirmedTheme: 'dark', status: 'written' });
  } finally {
    await rm(fixture, { force: true });
    await rmdir(folder);
  }
});

test('Desktop and registered projects can be read, and writes stay bound to the approved folder', async () => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'godpouri-desktop-')));
  const name = 'notes.txt';
  const file = join(folder, name);
  let fixtureParent = process.cwd();
  while (fixtureParent.split(sep).some(part => part.startsWith('.'))) fixtureParent = dirname(fixtureParent);
  const outside = await realpath(await mkdtemp(join(fixtureParent, 'godpouri-test-project-')));
  const project = join(outside, 'project');
  const second = join(outside, 'second');
  const config = join(outside, 'roots.json');
  const source = join(project, 'src', 'campus.js');
  await mkdir(join(project, 'src'), { recursive: true });
  await mkdir(second);
  const locations = [
    { alias: 'dental-ai', path: project, writable: false },
    { alias: 'test-project', path: second, writable: true }
  ];
  await writeFile(config, JSON.stringify(locations));
  const roots = await loadWindowsRoots(folder, config);
  const bucket = memoryBucket();
  const { entries } = bucket;
  const env = { APPROVAL_KEY: 'a'.repeat(64), BRIDGE_KEY: 'b'.repeat(64), OWNER_EMAIL: 'owner@example.test', SITE_ORIGIN: url, BUCKET: bucket };
  const send = (route, init) => site.fetch(new Request(route.startsWith('https:') ? route : url + route, init), env);
  const tool = async (name, args) => {
    const response = await send('/mcp', { method: 'POST', headers: { ...owner, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    return (await response.json()).result;
  };
  const pump = async (expected, min = 1) => {
    for (let i = 0; i < 10; i++) {
      const credentials = { 'x-demo-bridge': env.BRIDGE_KEY, 'x-godpouri-session': session };
      const response = await send('/desktop-bridge', { headers: credentials });
      const { jobs } = await response.json();
      if (jobs.length >= min) {
        for (const job of jobs) {
          assert.equal(job.kind, expected);
          let result;
          try {
            result = await handleLocalDesktopJob(roots, job);
          } catch (error) {
            result = { error: error.message };
          }
          const ack = await send('/desktop-bridge', {
            method: 'POST', headers: { ...credentials, 'content-type': 'application/json' }, body: JSON.stringify({ ...result, id: job.id, kind: job.kind })
          });
          assert.equal(ack.status, 200);
        }
        return;
      }
      await sleep(25);
    }
    assert.fail('Did not receive the expected Desktop request');
  };
  const line = 'fixture-' + randomUUID();
  const initialFile = 'mode=light\n' + line + '\n';
  await writeFile(file, initialFile);
  await writeFile(join(second, name), initialFile);
  await writeFile(source, '// comment\r\n' + 'const place = "campus";\r\n' + '/* extra */\r\n'.repeat(2200));
  try {
    const rootsRequest = tool('list_windows_roots', {});
    await pump('roots');
    const registered = (await rootsRequest).structuredContent.folders;
    assert.deepEqual(registered, [{ root: 'desktop', writable: true }, { root: 'dental-ai', writable: false },
      { root: 'test-project', writable: true }]);
    assert.ok(!JSON.stringify(registered).includes(outside));
    const findRequest = tool('find_windows_files', { root: 'dental-ai', query: 'campus' });
    await pump('find');
    assert.deepEqual((await findRequest).structuredContent.matches, [{ path: 'src/campus.js', kind: 'file' }]);
    const rangeRequest = tool('read_windows_file', { root: 'dental-ai', path: 'src/campus.js', first_line: 2, line_count: 2 });
    await pump('read');
    assert.deepEqual((await rangeRequest).structuredContent, {
      root: 'dental-ai', path: 'src/campus.js', first: 2, lineCount: 2, totalLines: 2202, text: 'const place = "campus";\r\n/* extra */\r\n',
      source: 'windows-project'
    });
    const outsideRequest = tool('list_windows_files', { root: 'other-project' });
    await pump('list');
    assert.equal((await outsideRequest).isError, true);
    const blockedEdit = tool('preview_windows_replacement', { root: 'dental-ai', path: 'src/campus.js', before: 'campus', after: 'stage', reason: 'fixture' });
    await pump('read');
    assert.equal((await blockedEdit).isError, true);
    const linkedFile = join(project, 'link.js');
    await link(source, linkedFile);
    try {
      await assert.rejects(handleLocalDesktopJob(roots, { kind: 'read', root: 'dental-ai', path: 'link.js' }), /not a regular unlinked file/);
    } finally {
      await rm(linkedFile);
    }
    const readPromise = tool('read_desktop_file', { path: name });
    await pump('read');
    const read = await readPromise;
    assert.equal(read.structuredContent.text, 'mode=light\n' + line + '\n');
    assert.equal([...entries.keys()].filter(key => key.startsWith('desktop/request/')).length, 0);
    const listPromise = tool('list_desktop_files', {});
    await pump('list');
    assert.deepEqual((await listPromise).structuredContent.entries, [{ name, kind: 'file' }]);
    assert.equal([...entries.keys()].filter(key => key.startsWith('desktop/request/')).length, 0);
    for (const unsafe of ['../notes.txt', 'C:/notes.txt', 'notes.txt:stream', '.env']) {
      assert.equal((await tool('read_desktop_file', { path: unsafe })).isError, true);
      await assert.rejects(handleLocalDesktopJob(roots, { kind: 'read', path: unsafe }));
    }
    const previewPromise = tool('preview_windows_replacement', { root: 'test-project', path: name, before: 'mode=light', after: 'mode=dark', reason: 'fixture' });
    const streamName = join(second, name) + ':godpouri-qa';
    if (process.platform === 'win32') await writeFile(streamName, 'metadata fixture');
    await pump('read');
    const preview = (await previewPromise).structuredContent;
    assert.equal(await readFile(file, 'utf8'), 'mode=light\n' + line + '\n');
    assert.ok(!preview.review_url.includes(name));
    const view = await send(preview.review_url, { headers: owner });
    const html = await view.text();
    assert.match(html, /تأیید و اعمال تغییر/);
    assert.match(html, /test-project\/notes\.txt/);
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)[1];
    const cookie = view.headers.get('set-cookie').split(';')[0];
    const approve = await send(preview.review_url, {
      method: 'POST', headers: { ...owner, cookie, origin: url, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf, decision: 'apply' })
    });
    assert.equal(approve.status, 200);
    const relayHeaders = { 'x-demo-bridge': env.BRIDGE_KEY, 'x-godpouri-session': session };
    const { jobs: [approved] } = await (await send('/desktop-bridge', { headers: relayHeaders })).json();
    assert.deepEqual((await (await send('/desktop-bridge', { headers: relayHeaders })).json()).jobs, []);
    await assert.rejects(handleLocalDesktopJob(roots, { ...approved, root: 'desktop' }), /changed after the preview/);
    assert.equal(await readFile(join(second, name), 'utf8'), initialFile);
    const result = await handleLocalDesktopJob(roots, approved);
    const saved = await send('/desktop-bridge', {
      method: 'POST', headers: { ...relayHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ ...result, id: approved.id, kind: 'replace' })
    });
    assert.equal(saved.status, 200);
    assert.equal(await readFile(join(second, name), 'utf8'), 'mode=dark\n' + line + '\n');
    if (process.platform === 'win32') assert.equal(await readFile(streamName, 'utf8'), 'metadata fixture');
    assert.equal(await readFile(file, 'utf8'), initialFile);
    const status = (await tool('windows_change_status', {})).structuredContent;
    assert.equal(status.status, 'written');
    assert.equal(status.root, 'test-project');
    assert.equal((await send(preview.review_url, { headers: owner })).status, 409);
  } finally {
    await rm(file, { force: true });
    await Promise.all([rm(source, { force: true }), rm(join(second, name), { force: true }), rm(config, { force: true })]);
    await Promise.all([rmdir(folder), rmdir(join(project, 'src')), rmdir(second)]);
    await rmdir(project);
    await rmdir(outside);
  }
});

test('each Windows installation uses a validated independent Sites address', () => {
  assert.equal(siteOrigin('https://my-private-trial.chatgpt.site/'), 'https://my-private-trial.chatgpt.site');
  for (const invalid of [null, 'http://my-private-trial.chatgpt.site', 'https://example.test',
    'https://my-private-trial.chatgpt.site/files', 'https://name@my-private-trial.chatgpt.site']) {
    assert.throws(() => siteOrigin(invalid), /private ChatGPT Site/);
  }
});

test('Android requires the owner and an exact approval and delivers each mutation once', async () => {
  const bucket = memoryBucket();
  const env = { APPROVAL_KEY: 'c'.repeat(64), BRIDGE_KEY: 'd'.repeat(64), ANDROID_BRIDGE_KEY: 'e'.repeat(64),
    OWNER_EMAIL: other['oai-authenticated-user-email'], SITE_ORIGIN: url, BUCKET: bucket };
  const headers = { 'x-godpouri-android': env.ANDROID_BRIDGE_KEY, 'x-godpouri-session': session, 'content-type': 'application/json' };
  const send = (path, init) => site.fetch(new Request(path.startsWith('https:') ? path : url + path, init), env);
  const tool = async (name, args, identity = other) => {
    const res = await send('/mcp', { method: 'POST', headers: { ...identity, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    return (await res.json()).result;
  };
  const getJobs = async () => (await (await send('/android-bridge', { headers })).json()).jobs;
  const receipt = (body) => send('/android-bridge', { method: 'POST', headers, body: JSON.stringify(body) });
  const inspect = async (waiting) => {
    for (let count = 0; count < 8; count++) {
      const [job] = await getJobs();
      if (job) {
        assert.equal(job.kind, 'inspect');
        assert.equal(job.path, 'notes.txt');
        assert.equal((await receipt({ id: job.id, kind: 'inspect', size: 32,
          sourceStamp: '1'.repeat(64), destinationStamp: '2'.repeat(64) })).status, 200);
        return (await waiting).structuredContent;
      }
      await sleep(40);
    }
    assert.fail('Android inspection request missing');
  };
  const form = async (review) => {
    const response = await send(review, { headers: other });
    assert.equal(response.status, 200);
    return { html: await response.text(), cookie: response.headers.get('set-cookie').split(';')[0] };
  };
  const decide = (review, { html, cookie }, decision) => send(review, {
    method: 'POST', headers: { ...other, cookie, origin: url, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: /name="csrf" value="([^"]+)"/.exec(html)[1], decision })
  });

  assert.equal((await tool('android_change_status', {}, owner)).isError, true);
  assert.equal((await send('/android-bridge', { headers: { 'x-godpouri-android': env.BRIDGE_KEY } })).status, 401);
  assert.equal((await send('/desktop-bridge', { headers: { 'x-demo-bridge': env.ANDROID_BRIDGE_KEY } })).status, 401);
  assert.equal((await tool('preview_android_delete', { path: '../notes.txt', reason: 'test' })).isError, true);

  const deleted = await inspect(tool('preview_android_delete', { path: 'notes.txt', reason: 'test only' }));
  assert.equal((await send(deleted.review_url, { headers: owner })).status, 403);
  assert.equal((await send(deleted.review_url.replace('/android-review/', '/desktop-review/'), { headers: other })).status, 403);
  const deletion = await form(deleted.review_url);
  assert.match(deletion.html, /حذف قابل‌بازگشت نیست/);
  assert.deepEqual(await getJobs(), []);
  assert.equal((await decide(deleted.review_url, { ...deletion, cookie: '' }, 'apply')).status, 403);
  assert.equal((await decide(deleted.review_url, deletion, 'cancel')).status, 200);
  assert.deepEqual(await getJobs(), []);
  assert.equal((await tool('android_change_status', {})).structuredContent.status, 'cancelled');

  const moved = await inspect(tool('preview_android_move', { path: 'notes.txt', destination_folder: 'Archive', reason: 'test only' }));
  assert.equal(moved.target, 'Archive/notes.txt');
  const movement = await form(moved.review_url);
  assert.match(movement.html, /Archive\/notes\.txt/);
  const decisions = await Promise.all([decide(moved.review_url, movement, 'apply'), decide(moved.review_url, movement, 'apply')]);
  assert.deepEqual(decisions.map(response => response.status).sort(), [200, 409]);
  // رسید هنوز نرسیده. حتی توی همین فاصله هم درخواست گوشی باید یک بار تحویل بشه.
  const deliveries = (await Promise.all([getJobs(), getJobs()])).flat();
  assert.equal(deliveries.length, 1);
  const [approved] = deliveries;
  assert.equal(approved.kind, 'apply');
  assert.equal(approved.destination, 'Archive');
  assert.equal(approved.sourceStamp, '1'.repeat(64));
  assert.equal((await receipt({ kind: 'apply', id: approved.id, verified: true })).status, 200);
  assert.equal((await tool('android_change_status', {})).structuredContent.status, 'done');
  assert.deepEqual(await getJobs(), []);

  const approvedDelete = await inspect(tool('preview_android_delete', { path: 'notes.txt', reason: 'disposable test' }));
  const deleteForm = await form(approvedDelete.review_url);
  assert.equal((await decide(approvedDelete.review_url, deleteForm, 'apply')).status, 200);
  const [deleteJob] = await getJobs();
  assert.equal(deleteJob.action, 'delete');
  assert.equal(deleteJob.target, null);
  assert.equal((await receipt({ kind: 'apply', id: deleteJob.id, verified: false })).status, 200);
  assert.equal((await tool('android_change_status', {})).structuredContent.status, 'failed');
  assert.equal((await receipt({ kind: 'apply', id: deleteJob.id, verified: true })).status, 409);
  assert.equal((await tool('android_change_status', {})).structuredContent.status, 'failed');
});

test('pairing verifies the selected Site before the Windows key is sent', async () => {
  const demo = testSite();
  await checkPairedSite(url, 'test-service-token', demo.env.BRIDGE_KEY, (address, init) => {
    assert.equal(init.headers['x-demo-bridge'], undefined);
    assert.equal(init.redirect, 'error');
    return demo.send(address.href, init);
  });
  await assert.rejects(readBridgeResponse(new Response('fixture response'), 5), /too large/);
  demo.env.WINDOWS_DESKTOP_PAIR_KEY = 'e'.repeat(64);
  await checkPairedSite(url, 'test-service-token', demo.env.WINDOWS_DESKTOP_PAIR_KEY, (a,i) => demo.send(a.href,i), 'personal');
  const personal = { 'x-demo-bridge':demo.env.WINDOWS_DESKTOP_PAIR_KEY, 'x-godpouri-session':session, 'x-godpouri-key-slot':'personal', 'x-godpouri-path-version':'1' };
  assert.equal((await demo.send('/device-bridge/windows',{method:'HEAD',headers:personal})).status,200);
  assert.equal((await demo.send('/device-bridge/windows',{method:'DELETE',headers:personal})).status,200);
  assert.equal((await demo.bridge('GET')).status,200);
});

test('all eight attended Windows file operations work on a disposable folder', { skip: process.platform !== 'win32' }, async () => {
  const result = await runWindowsScript(new URL('./tests/windows-actions.test.ps1', import.meta.url), {}, 60_000);
  assert.equal(result.verified, 8);
});

test('device sessions and the site-scoped owner stay bound to the first authorized identity', async () => {
  const demo = testSite();
  const status = async () => (await demo.tool('windows_change_status', {})).structuredContent;
  const info = await demo.mcp('initialize', {});
  const toolNames = ['request_device_file_action', 'request_device_app', 'get_device_action', 'list_device_folders', 'read_device_path', 'write_device_path'];
  const initial = await status();
  assert.equal(initial.serverVersion, info.serverInfo.version);
  assert.deepEqual(initial.deviceTools, toolNames);
  assert.equal(initial.connection, 'offline');
  const phone = (await demo.tool('android_change_status', {})).structuredContent;
  assert.deepEqual(phone.deviceTools, toolNames);
  assert.equal(phone.connection, 'unconfigured');
  assert.equal((await demo.tool('request_device_app', { device: 'android', operation: 'list' })).isError, true);
  assert.equal((await demo.send('/bridge-handshake/android?challenge=' + randomUUID())).status, 503);
  assert.equal((await demo.tool('read_demo_file', {})).isError, undefined);
  const changedIdentity = { ...owner, 'oai-authenticated-user-id': 'replacement-account' };
  assert.equal((await demo.tool('read_demo_file', {}, changedIdentity)).isError, true);
  assert.equal((await demo.bridge('GET')).status, 200);
  assert.equal((await status()).connection, 'online');
  const conflict = await demo.send('/device-bridge/windows', {
    headers: { 'x-demo-bridge': demo.env.BRIDGE_KEY, 'x-godpouri-session': randomUUID() }
  });
  assert.equal(conflict.status, 423);
});

test('an attended file action is private in storage, claimed once, and reports the exact returned bytes', async () => {
  const demo = testSite();
  const args = { device: 'windows', operation: 'read', hint: 'یادداشت جلسه', encoding: 'utf8', offset: 0, length: 99 };
  const requested = (await demo.tool('request_device_file_action', args)).structuredContent;
  const status = () => demo.tool('get_device_action', { device: 'windows', id: requested.id });
  assert.equal((await status()).structuredContent.status, 'waiting');
  const stored = await (await demo.env.BUCKET.get('attended/windows.json')).json();
  assert.ok(!JSON.stringify(stored).includes(args.hint));
  const headers = { 'x-demo-bridge': demo.env.BRIDGE_KEY, 'x-godpouri-session': session, 'content-type': 'application/json' };
  const poll = async () => (await (await demo.send('/device-bridge/windows', { headers })).json()).job;
  const jobs = (await Promise.all([poll(), poll()])).filter(Boolean);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].hint, args.hint);
  assert.equal((await status()).structuredContent.status, 'claimed');
  const bytes = Buffer.from('گاد پوری');
  const body = JSON.stringify({ id: requested.id, status: 'done', result: { name: 'notes.txt', size: bytes.length, data: bytes.toString('base64') } });
  const receipt = () => demo.send('/device-bridge/windows', { method: 'POST', headers, body });
  assert.equal((await receipt()).status, 200);
  assert.equal((await receipt()).status, 200);
  const result = (await status()).structuredContent;
  assert.equal(result.status, 'done');
  assert.equal(result.result.text, bytes.toString());
  assert.equal(result.result.nextOffset, bytes.length);
  const settled = await (await demo.env.BUCKET.get('attended/windows.json')).json();
  assert.ok(!JSON.stringify(settled).includes('notes.txt'));
  assert.equal(settled.payload, undefined);
});

test('Android can return a launcher listing or cancel a local request without launching anything', async () => {
  const demo = testSite();
  demo.env.ANDROID_BRIDGE_KEY = 'e'.repeat(64);
  const headers = { 'x-godpouri-android': demo.env.ANDROID_BRIDGE_KEY, 'x-godpouri-session': session, 'content-type': 'application/json' };
  for (const operation of ['list', 'open']) {
    const args = { device: 'android', operation, application: 'دفترچه' };
    const { id } = (await demo.tool('request_device_app', args)).structuredContent;
    const poll = await demo.send('/device-bridge/android', { headers });
    assert.equal((await poll.json()).job.operation, operation);
    const body = operation === 'open' ? { id, status: 'cancelled' } : { id, status: 'done', result: { apps: ['دفترچه'], truncated: false } };
    const receipt = await demo.send('/device-bridge/android', { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal(receipt.status, 200);
    const settled = (await demo.tool('get_device_action', { device: 'android', id })).structuredContent;
    assert.equal(settled.status, body.status);
    if (operation === 'list') assert.deepEqual(settled.result.apps, ['دفترچه']);
  }
});

test('an expired demo approval leaves later proposals available', async () => {
  const demo = testSite();
  const state = { revision: 2, theme: 'light', pending: { id: randomUUID(), before: 'light', after: 'dark', approvedAt: Date.now() - 20 * 60_000 } };
  await demo.env.BUCKET.put('test-file-state.json', JSON.stringify(state), { onlyIf: new Headers({ 'if-none-match': '*' }) });
  assert.equal((await demo.tool('read_demo_file', {})).structuredContent.status, 'unconfirmed');
  assert.ok((await demo.preview()).startsWith(url + '/review/'));
});

test('chat paths read, edit, safely stage and revoke access on a real Windows volume', { skip:process.platform !== 'win32' }, async () => {
  const demo = testSite();
  const parent = process.env.GODPOURI_TEST_PROJECT_PARENT ?? dirname(dirname(fileURLToPath(import.meta.url)));
  const root = await realpath(await mkdtemp(join(parent, 'godpouri-grant-test-')));
  const restricted = join(root,'خواندنی'), filename=join(root,'یادداشت.txt'), locked=join(restricted,'فقط.txt'), created=join(root,'تازه.txt');
  const catalog = join(root, 'catalog.mjs');
  await mkdir(restricted);
  const settings = async (folder,writable) => {
    const s=await lstat(folder,{bigint:true});
    return {path:folder,writable,identity:String(s.dev)+':'+String(s.ino)};
  };
  const paths=await WindowsPathSession.open([await settings(root,true),await settings(restricted,false)]);
  const headers={'x-demo-bridge':demo.env.BRIDGE_KEY,'x-godpouri-session':session,'x-godpouri-path-version':'1','content-type':'application/json'};
  const original='a'.repeat(65534)+'عبارت قبلی'+'c'.repeat(2 * 1024 * 1024);
  const native=(job)=>paths.run({...job,until:Date.now()+120000});
  async function fromChat(name,args) {
    const ownerCall=demo.tool(name,{device:'windows',...args});
    let job;
    for (let i=0;i<30&&!job;i++) {
      job=(await (await demo.send('/device-bridge/windows',{headers})).json()).job;
      if (!job) await sleep(30);
    }
    assert.ok(job);
    const body={id:job.id,...await paths.run(job)};
    const result=await demo.send('/device-bridge/windows',{method:'POST',headers,body:JSON.stringify(body)});
    assert.equal(result.status,200);
    const response=(await ownerCall).structuredContent;
    return response.result ?? (await demo.tool('get_device_action',{device:'windows',id:job.id})).structuredContent.result;
  }
  try {
    await writeFile(filename,original);
    await writeFile(locked,'بمان');
    assert.equal((await demo.tool('read_device_path',{device:'windows',path:filename})).isError,true);
    await demo.send('/device-bridge/windows',{headers});
    const oldClient = await demo.tool('read_device_path', {device:'windows', path:filename, countText:'عبارت'});
    assert.equal(oldClient.isError, true);
    assert.match(oldClient.content[0].text, /۴.۵/);
    headers['x-godpouri-path-version'] = '2';
    await demo.send('/device-bridge/windows', {headers, method:'HEAD'});
    assert.equal((await fromChat('list_device_folders',{})).folders.length,2);
    const page=await fromChat('read_device_path',{path:filename,length:48000});
    assert.equal(page.text,original.slice(0,48000));
    assert.equal(page.more,true);
    const boundary=await fromChat('read_device_path',{path:filename,length:65535,revision:page.revision});
    assert.equal(boundary.nextOffset,65534);
    const continuation=await fromChat('read_device_path',{path:filename,offset:boundary.nextOffset,length:8,revision:page.revision});
    assert.ok(continuation.text.startsWith('عبار'));
    const edited=await fromChat('write_device_path',{path:filename,operation:'edit',before:'عبارت قبلی',after:'متن تازه',revision:page.revision});
    assert.equal(edited.committed,true);
    assert.equal((await demo.tool('windows_change_status',{})).structuredContent.lastPathAction.revision,edited.revision);
    assert.equal(await readFile(filename,'utf8'),original.replace('عبارت قبلی','متن تازه'));
    assert.equal((await fromChat('write_device_path',{path:filename,operation:'replace',revision:page.revision,data:'نباید ثبت شود'})).code,'changed');
    assert.equal((await fromChat('write_device_path',{path:locked,operation:'edit',before:'بمان',after:'تغییر'})).code,'permission');
    const countReadOnly = await fromChat('read_device_path', {path:locked, countText:'بمان'});
    assert.equal(countReadOnly.matches, 1);
    assert.equal((await fromChat('write_device_path', {
      path:locked, operation:'replace_all', before:'بمان', after:'تغییر', expectedMatches:1, revision:countReadOnly.revision
    })).code, 'permission');

    const rows = 4096;
    const before = "status: 'draft'";
    const after = "وضعیت: 'نهایی'";
    const prefix = '// ' + 'a'.repeat(65529) + '\n';
    const originalCode = prefix + Array.from({length:rows}, (_, i) => '({id:' + i + ', ' + before + '});\r\n').join('');
    const expectedCode = originalCode.replaceAll(before, after);
    await writeFile(catalog, originalCode);
    const count = await fromChat('read_device_path', {path:catalog, countText:before});
    assert.equal(count.matches, rows);
    const sweep = {path:catalog, operation:'replace_all', before, after, expectedMatches:rows, revision:count.revision};
    for (const expectedMatches of [rows - 1, rows + 1]) {
      assert.equal((await fromChat('write_device_path', {...sweep, expectedMatches})).code, 'count');
      assert.equal(await readFile(catalog, 'utf8'), originalCode);
    }
    const changed = await fromChat('write_device_path', sweep);
    assert.equal(changed.replacements, rows);
    assert.equal(changed.committed, true);
    const queries = [
      {offset:0, length:96}, {offset:changed.size - 96, length:96, encoding:'base64'},
      {countText:before}, {countText:after}
    ];
    const reads = queries.map(query => demo.tool('read_device_path', {
      device:'windows', path:catalog, revision:changed.revision, ...query
    }));
    const delivered = new Set();
    const deadline = Date.now() + 25_000;
    while (delivered.size < queries.length && Date.now() < deadline) {
      const inbox = await demo.send('/device-bridge/windows', {headers});
      const {job} = await inbox.json();
      if (!job) { await sleep(70); continue; }
      assert.equal(delivered.has(job.id), false);
      delivered.add(job.id);
      const receipt = await paths.run(job);
      assert.equal(receipt.status, 'done');
      assert.equal((await demo.send('/device-bridge/windows', {
        method:'POST', headers, body:JSON.stringify({id:job.id, ...receipt})
      })).status, 200);
    }
    assert.equal(delivered.size, queries.length);
    const pieces = [];
    for (const read of reads) {
      let response = (await read).structuredContent;
      if (!response.result) response = (await demo.tool('get_device_action', {device:'windows', id:response.id})).structuredContent;
      assert.equal(response.status, 'done');
      assert.equal(response.result.revision, changed.revision);
      pieces.push(response.result);
    }
    assert.equal(pieces[0].text, expectedCode.slice(0, 96));
    assert.deepEqual(Buffer.from(pieces[1].base64, 'base64'), Buffer.from(expectedCode).subarray(-96));
    assert.equal(pieces[2].matches, 0);
    assert.equal(pieces[3].matches, rows);
    const bytes = [];
    let offset = 0;
    do {
      const part = await fromChat('read_device_path', {path:catalog, offset, encoding:'base64', revision:changed.revision});
      bytes.push(Buffer.from(part.base64, 'base64'));
      offset = part.nextOffset;
    } while (offset < changed.size);
    assert.deepEqual(Buffer.concat(bytes), Buffer.from(expectedCode));
    assert.deepEqual(await readFile(catalog), Buffer.from(expectedCode));
    assert.equal((await fromChat('write_device_path', sweep)).code, 'changed');
    assert.equal((await fromChat('read_device_path', {path:catalog, countText:before})).matches, 0);

    // «aaa» دو بار به «aa» می‌خوره، ولی برای جایگزینی سراسری فقط یک بخش مصرف می‌شه.
    await writeFile(catalog, 'aaa');
    const overlap = await fromChat('read_device_path', {path:catalog, countText:'aa'});
    assert.equal(overlap.matches, 1);
    const overlappingEdit = {path:catalog, before:'aa', after:'b', revision:overlap.revision};
    assert.equal((await fromChat('write_device_path', {...overlappingEdit, operation:'edit'})).code, 'match');
    assert.equal((await fromChat('write_device_path', {...overlappingEdit, operation:'replace_all', expectedMatches:1})).replacements, 1);
    assert.equal(await readFile(catalog, 'utf8'), 'ba');
    assert.equal((await native({path:'یادداشت.txt',operation:'read',offset:0,length:1})).code,'ambiguous');
    const payload='ب'.repeat(24000), last='ت'.repeat(23000);
    const first=await fromChat('write_device_path',{path:created,operation:'create',data:payload,final:false});
    assert.equal(first.committed,false);
    await assert.rejects(lstat(created),{code:'ENOENT'});
    const mid=await fromChat('write_device_path',{path:created,operation:'create',data:payload,offset:first.nextOffset,transferId:first.transferId,final:false});
    assert.equal(mid.nextOffset,96000);
    const repeated=await fromChat('write_device_path',{path:created,operation:'create',data:payload,offset:first.nextOffset,transferId:first.transferId,final:false});
    assert.equal(repeated.nextOffset,mid.nextOffset);
    const final=await fromChat('write_device_path',{path:created,operation:'create',data:last,offset:mid.nextOffset,transferId:first.transferId});
    assert.equal(final.committed,true);
    assert.equal(await readFile(created,'utf8'),payload+payload+last);
    const staged=await fromChat('write_device_path',{path:created,operation:'replace',revision:final.revision,data:'موقت',final:false});
    assert.equal((await fromChat('write_device_path',{path:created,operation:'cancel',transferId:staged.transferId})).cancelled,true);
    assert.equal(await readFile(created,'utf8'),payload+payload+last);
    paths.grants=[];
    assert.equal((await native({path:catalog,operation:'count_matches',before:'YQ=='})).code,'permission');
    assert.equal((await native({path:filename,operation:'read',offset:0,length:2})).code,'permission');
  } finally {
    await paths.close();
    for (const file of [filename,locked,created,catalog]) await rm(file,{force:true});
    await rmdir(restricted);
    await rmdir(root);
  }
});
