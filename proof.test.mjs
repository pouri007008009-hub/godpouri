import assert from 'node:assert/strict';
// این کد مال گادپوریه — تست خواندن، پیش‌نمایش و تأیید تغییر روی فایل واقعی.
import { mkdtemp, realpath, readFile, writeFile, rm, rmdir, mkdir, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import site from './dist/server/index.js';
import { applyApprovedFixture, siteOrigin } from './bridge.mjs';

const url = 'https://demo.example';
const owner = { 'oai-authenticated-user-id': 'u1', 'oai-authenticated-user-email': 'owner@example.test' };
const other = { 'oai-authenticated-user-id': 'u2', 'oai-authenticated-user-email': 'other@example.test' };

class Bucket {
  content;
  revision = 0;
  async get() {
    return this.content ? { etag: String(this.revision), json: async () => JSON.parse(this.content) } : null;
  }
  async put(_name, content, { onlyIf }) {
    if (this.content ? onlyIf.etagMatches !== String(this.revision) : onlyIf.get?.('if-none-match') !== '*') return null;
    this.revision++;
    this.content = content;
    return { etag: String(this.revision) };
  }
}

function memoryBucket() {
  const entries = new Map();
  let revision = 0;
  return {
    entries,
    async get(key) { return entries.get(key) ?? null; },
    async put(key, content, options) {
      const existing = entries.get(key);
      if (options?.onlyIf?.get?.('if-none-match') === '*' && existing) return null;
      if (options?.onlyIf?.etagMatches && options.onlyIf.etagMatches !== existing?.etag) return null;
      const value = { etag: String(++revision), json: async () => JSON.parse(content) };
      entries.set(key, value);
      return value;
    },
    async delete(key) { entries.delete(key); },
    async list({ prefix, limit }) { return { objects: [...entries.keys()].filter(key => key.startsWith(prefix)).slice(0, limit).map(key => ({ key })) }; }
  };
}

function testSite() {
  const env = { APPROVAL_KEY: 'a'.repeat(64), BRIDGE_KEY: 'b'.repeat(64), OWNER_EMAIL: 'owner@example.test', SITE_ORIGIN: url, BUCKET: new Bucket() };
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
    method, headers: { 'x-demo-bridge': key, 'content-type': 'application/json' }, body: content && JSON.stringify(content)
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
  const a = testSite();
  const tools = (await a.mcp('tools/list')).tools;
  assert.ok(tools.length > 1 && tools.every(t => t.annotations.readOnlyHint));
  assert.equal((await a.tool('apply_approved_demo_file_change', {})).isError, true);
  assert.equal((await a.tool('read_demo_file', {}, other)).isError, true);
  const review = await a.preview();
  assert.equal(a.env.BUCKET.content, undefined);
  assert.equal((await a.send(review, { headers: other })).status, 403);
  assert.equal((await a.open(review.replace(/.$/, review.endsWith('z') ? 'a' : 'z'))).status, 403);
  const proof = await a.form(review);
  assert.equal(a.env.BUCKET.content, undefined);
  assert.equal((await a.decide(review, proof, 'apply', 'https://foreign.example')).status, 403);
  assert.equal((await a.decide(review, { ...proof, cookie: '' }, 'apply')).status, 403);
  assert.equal((await a.decide(review, proof, 'apply', url, other)).status, 403);
  assert.equal(a.env.BUCKET.content, undefined);
  assert.equal((await a.bridge('GET', null, 'c'.repeat(64))).status, 401);
  assert.equal((await a.decide(review, { ...proof, cookie: '' }, 'apply', 'null')).status, 403);
  assert.equal((await a.decide(review, proof, 'cancel', 'null')).status, 200);
  assert.equal(JSON.parse(a.env.BUCKET.content).theme, 'light');
  assert.equal(JSON.parse(a.env.BUCKET.content).pending, null);
  assert.equal((await a.decide(review, proof, 'apply')).status, 409);
});

test('only the exact approved change can be written and acknowledged once', async () => {
  const a = testSite();
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'godpouri-test-')));
  const fixture = pathToFileURL(join(folder, 'demo-settings.txt'));
  const review = await a.preview();
  const proof = await a.form(review);
  await writeFile(fixture, 'theme=light\n');
  try {
    const clicks = await Promise.all([a.decide(review, proof, 'apply'), a.decide(review, proof, 'apply')]);
    assert.deepEqual(clicks.map(r => r.status).sort(), [200, 409]);
    assert.equal(await readFile(fixture, 'utf8'), 'theme=light\n');
    const { pending, revision } = await (await a.bridge('GET')).json();
    assert.equal((await a.bridge('POST', { id: pending.id, revision, verification: ['theme=light\n'] })).status, 409);
    await writeFile(fixture, 'theme=local-edit\n');
    await assert.rejects(applyApprovedFixture(fixture, pending), /no longer matches/);
    assert.equal(await readFile(fixture, 'utf8'), 'theme=local-edit\n');
    await writeFile(fixture, 'theme=light\n');
    const readback = await applyApprovedFixture(fixture, pending);
    assert.equal(readback, 'theme=dark\n');
    await assert.rejects(applyApprovedFixture(fixture, pending), /no longer matches/);
    const receipt = { id: pending.id, revision, verification: [readback] };
    assert.equal((await a.bridge('POST', receipt)).status, 200);
    assert.equal((await a.bridge('POST', receipt)).status, 200);
    assert.equal((await a.bridge('POST', { ...receipt, revision: revision - 1 })).status, 400);
    assert.deepEqual((await a.tool('read_demo_file', {})).structuredContent, { file: 'demo-settings.txt', confirmedTheme: 'dark', status: 'written' });
  } finally {
    await rm(fixture, { force: true });
    await rm(folder, { force: true, recursive: false }).catch(() => {});
  }
});

test('Desktop and registered projects can be read, and writes stay bound to the approved folder', async () => {
  const { randomUUID } = await import('node:crypto');
  const { handleLocalDesktopJob, loadWindowsRoots } = await import('./desktop-local.mjs');
  const { setTimeout: sleep } = await import('node:timers/promises');
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'godpouri-desktop-')));
  const name = 'notes.txt';
  const file = join(folder, name);
  const outside = await realpath(await mkdtemp(join(process.cwd(), 'godpouri-test-project-')));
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
      const credentials = { 'x-demo-bridge': env.BRIDGE_KEY };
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
    assert.equal(entries.size, 0);
    const listPromise = tool('list_desktop_files', {});
    await pump('list');
    assert.deepEqual((await listPromise).structuredContent.entries, [{ name, kind: 'file' }]);
    assert.equal(entries.size, 0);
    for (const unsafe of ['../notes.txt', 'C:/notes.txt', 'notes.txt:stream', '.env']) {
      assert.equal((await tool('read_desktop_file', { path: unsafe })).isError, true);
      await assert.rejects(handleLocalDesktopJob(roots, { kind: 'read', path: unsafe }));
    }
    const previewPromise = tool('preview_windows_replacement', { root: 'test-project', path: name, before: 'mode=light', after: 'mode=dark', reason: 'fixture' });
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
    const relayHeaders = { 'x-demo-bridge': env.BRIDGE_KEY };
    const { jobs: [approved] } = await (await send('/desktop-bridge', { headers: relayHeaders })).json();
    await assert.rejects(handleLocalDesktopJob(roots, { ...approved, root: 'desktop' }), /changed after the preview/);
    assert.equal(await readFile(join(second, name), 'utf8'), initialFile);
    await pump('replace');
    assert.equal(await readFile(join(second, name), 'utf8'), 'mode=dark\n' + line + '\n');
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
  const { setTimeout: sleep } = await import('node:timers/promises');
  const bucket = memoryBucket();
  const env = { APPROVAL_KEY: 'c'.repeat(64), BRIDGE_KEY: 'd'.repeat(64), ANDROID_BRIDGE_KEY: 'e'.repeat(64),
    OWNER_EMAIL: other['oai-authenticated-user-email'], SITE_ORIGIN: url, BUCKET: bucket };
  const headers = { 'x-godpouri-android': env.ANDROID_BRIDGE_KEY, 'content-type': 'application/json' };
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
  assert.equal((await receipt({ kind: 'apply', id: deleteJob.id, verified: true })).status, 200);
  assert.equal((await tool('android_change_status', {})).structuredContent.status, 'failed');
});
