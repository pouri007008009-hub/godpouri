const FILE_NAME = 'demo-settings.txt';
const SERVER_VERSION = '4.5.0';
const STATE_KEY = 'test-file-state.json';
const THEMES = new Set(['light', 'dark']);
const VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'];
const INITIAL = { revision: 0, theme: 'light', pending: null, last: null };
const COOKIE = '__Secure-godpouri-review';
const enc = new TextEncoder();
const dec = new TextDecoder();
const CACHE = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const previewInput = { type: 'object', properties: { theme: { type: 'string', enum: [...THEMES] } }, required: ['theme'], additionalProperties: false };
const previewDescription = 'از godpouri پیش‌نمایش دقیق بگیر؛ فارسی بگو کدام فایل، چرا و به چه مقدار تغییر می‌کند. لینک review_url را واضح و قابل کلیک با برچسب «بررسی و تأیید تغییر» نشان بده. منتظر بمان تا کاربر در همان صفحه تصمیم بگیرد. فقط بعد از نتیجهٔ read_demo_file با وضعیت written بگو فایل تغییر کرده است.';
const tools = [
  ...desktopTools(),
  ...androidTools(),
  ...attendedTools(),
  ...pathTools(),
  {
    name: 'read_demo_file', title: 'وضعیت فایل آزمایشی',
    description: 'مقدار آخرین بازخوانی تأییدشده از فایل ویندوز و وضعیت در انتظار، لغوشده، یا اعمال‌شده را می‌خواند.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: readOnly
  },
  { name: 'preview_demo_file_change_text', title: 'پیش‌نمایش و لینک تأیید', description: previewDescription, inputSchema: previewInput, annotations: readOnly },
  { name: 'preview_demo_file_change', title: 'پیش‌نمایش تغییر فایل', description: previewDescription, inputSchema: previewInput, annotations: readOnly }
];

const json = (value, status = 200) => Response.json(value, { status, headers: CACHE });
const reply = (message, other = {}) => ({ content: [{ type: 'text', text: message }], ...other });
const fail = message => reply(message, { isError: true });
function chatData(value) {
  const data = String(value);
  // متن فایل ممکنه خودش کد یا لینک Markdown باشه. حصار رو از بلندترین بک‌تیک داخل متن بلندتر بگیر.
  let width = 3;
  for (const match of data.matchAll(/`+/g)) width = Math.max(width, match[0].length + 1);
  const fence = '`'.repeat(width);
  return fence + '\n' + data + '\n' + fence;
}
const htmlEntities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = value => String(value).replace(/[&<>"']/g, character => htmlEntities[character]);
function base64url(value) {
  let binary = '';
  for (let offset = 0; offset < value.length; offset += 16_384) {
    binary += String.fromCharCode(...value.subarray(offset, offset + 16_384));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const fromBase64url = value => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

async function hmacKey(secret) {
  if (!/^[a-f0-9]{64}$/.test(secret ?? '')) throw new Error('Approval key is not configured');
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function signed(value, secret) {
  const body = base64url(enc.encode(JSON.stringify(value)));
  const mac = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(body));
  return body + '.' + base64url(new Uint8Array(mac));
}

async function verify(token, purpose, owner, secret) {
  if (!token || !/^[\w-]{1,1500}\.[\w-]{43}$/.test(token)) return null;
  try {
    const [body, signature] = token.split('.');
    const bytes = fromBase64url(signature);
    if (base64url(bytes) !== signature || !await crypto.subtle.verify('HMAC', await hmacKey(secret), bytes, enc.encode(body))) return null;
    const value = JSON.parse(dec.decode(fromBase64url(body)));
    return value.purpose === purpose && value.owner === owner && value.until > Date.now() ? value : null;
  } catch {
    return null;
  }
}

async function trustedOwner(request, env) {
  // این دو هدر رو از درگاه Sites می‌گیریم. اگه مسیر میزبانی عوض شد، منبع هویت رو دوباره بررسی کن.
  const email = request.headers.get('oai-authenticated-user-email')?.toLowerCase();
  const id = request.headers.get('oai-authenticated-user-id');
  if (!id || !email || email !== env.OWNER_EMAIL?.toLowerCase()) return null;
  if (env.OWNER_USER_ID) return id === env.OWNER_USER_ID ? id : null;
  const key = 'account/owner-id.json';
  const expected = await desktopHash(['owner-id', env.SITE_ORIGIN, id].join('\n'));
  const pinned = await env.BUCKET.get(key);
  if (pinned) return (await pinned.json()).tag === expected ? id : null;
  // اولین ورود مالک رو با شناسهٔ همین سایت ثبت کن. دفعهٔ بعد همون حساب باید برگرده.
  if (await env.BUCKET.put(key, JSON.stringify({ tag: expected }), firstWrite())) return id;
  const concurrent = await env.BUCKET.get(key);
  return concurrent && (await concurrent.json()).tag === expected ? id : null;
}

async function ownerBinding(owner, secret) {
  const tag = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode('owner:' + owner));
  return base64url(new Uint8Array(tag));
}

function validJob(job) {
  return !!job && /^[a-f0-9-]{36}$/.test(job.id) && THEMES.has(job.before) && THEMES.has(job.after) &&
    job.before !== job.after && Number.isSafeInteger(job.approvedAt) && job.approvedAt > 0;
}

async function readState(bucket) {
  const object = await bucket.get(STATE_KEY);
  if (!object) return { state: INITIAL, etag: null };
  const state = await object.json();
  const job = state.pending;
  if (job && !(job.approvedAt + 15 * 60_000 > Date.now())) {
    const last = { outcome: 'unconfirmed', id: job.id, after: job.after };
    await writeState(bucket, object.etag, { ...state, pending: null, last });
    const refreshed = await bucket.get(STATE_KEY);
    return refreshed ? { state: await refreshed.json(), etag: refreshed.etag } : { state: INITIAL, etag: null };
  }
  return { state, etag: object.etag };
}

async function writeState(bucket, etag, state) {
  // دو تب ممکنه هم‌زمان فرم رو بفرستن. فقط تبی باید جلو بره که هنوز همون نسخه رو می‌بینه.
  const onlyIf = etag ? { etagMatches: etag } : new Headers({ 'if-none-match': '*' });
  return !!await bucket.put(STATE_KEY, JSON.stringify(state), { onlyIf, httpMetadata: { contentType: 'application/json' } });
}

function details(before, after) {
  return {
    file: FILE_NAME,
    reason: after === 'dark' ? 'برای امتحان حالت تیره در تنظیمات نمونه.' : 'برای بازگرداندن تنظیمات نمونه به حالت روشن.',
    before: 'theme=' + before,
    after: 'theme=' + after,
    impact: 'فقط یک سطر از همین فایل آزمایشی تغییر می‌کند.'
  };
}

function statusText(state) {
  if (state.pending) return 'تأیید ثبت شده است و بازخوانی فایل ویندوز هنوز نرسیده.';
  if (state.last?.outcome === 'written') return 'فایل ویندوز نوشته و بازخوانی شده است.';
  if (state.last?.outcome === 'cancelled') return 'پیشنهاد لغو شد و فایل تغییر نکرد.';
  if (state.last?.outcome === 'unconfirmed') return 'مهلت رسید تمام شد. مقدار فایل آزمایشی را روی دستگاه بررسی کن.';
  return 'تغییری ثبت نشده است.';
}

async function readBody(request, type, limit = 8192) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== type || !request.body) return null;
  const reader = request.body.getReader();
  const chunks = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return dec.decode(bytes);
}

async function readJson(request, limit) {
  const raw = await readBody(request, 'application/json', limit);
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

async function mcp(request, env) {
  const body = await readJson(request, 1_000_000);
  if (!body || body.jsonrpc !== '2.0') return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid MCP request' } }, 400);
  const { id, method, params = {} } = body;
  if (id == null) return new Response(null, { status: 202, headers: CACHE });
  const ok = result => json({ jsonrpc: '2.0', id, result });
  if (method === 'server/discover' || method === 'initialize') {
    const protocolVersion = VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : VERSIONS[0];
    return ok({
      supportedVersions: VERSIONS, protocolVersion,
      serverInfo: { name: 'godpouri', version: SERVER_VERSION },
      capabilities: { tools: {} }
    });
  }
  if (method === 'tools/list') return ok({ tools });
  if (method !== 'tools/call') return json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method unavailable' } });
  const owner = await trustedOwner(request, env);
  if (!owner) return ok(fail('این ابزار فقط برای مالک حساب godpouri در دسترس است.'));
  const name = params?.name;
  if (!tools.some(tool => tool.name === name)) return ok(fail('این ابزار در نسخهٔ فعلی در دسترس نیست.'));
  if (deviceActionTools.has(name)) return ok(await callDeviceAction(name, params.arguments ?? {}, owner, env));
  if (windowsFileActions.has(name)) return ok(await callDesktopTool(name, params.arguments ?? {}, owner, env));
  if (androidActions.has(name)) return ok(await callAndroidTool(name, params.arguments ?? {}, owner, env));
  const { state } = await readState(env.BUCKET);
  if (name === 'read_demo_file') {
    return ok(reply(FILE_NAME + '\ntheme=' + state.theme + '\n' + statusText(state), {
      structuredContent: { file: FILE_NAME, confirmedTheme: state.theme, status: state.pending ? 'pending' : state.last?.outcome ?? 'initial' }
    }));
  }
  const after = params?.arguments?.theme;
  if (!THEMES.has(after) || after === state.theme) return ok(fail('مقدار دیگر را انتخاب کن تا پیش‌نمایش ساخته شود.'));
  if (state.pending) return ok(fail('تغییر قبلی منتظر بازخوانی فایل ویندوز است.'));
  const ownerTag = await ownerBinding(owner, env.APPROVAL_KEY);
  const review = { purpose: 'review', id: crypto.randomUUID(), owner: ownerTag, revision: state.revision, before: state.theme, after, until: Date.now() + 15 * 60_000 };
  const token = await signed(review, env.APPROVAL_KEY);
  const review_url = new URL('/review/' + token, env.SITE_ORIGIN).href;
  const shown = details(review.before, review.after);
  return ok(reply([
    shown.file, shown.reason, 'فعلی: ' + shown.before, 'پیشنهادی: ' + shown.after, shown.impact,
    'هنوز فایل تغییر نکرده است.',
    '[بررسی و تأیید تغییر](' + review_url + ')'
  ].join('\n'), { structuredContent: { ...shown, review_url } }));
}

const css = `
  html { color-scheme: light dark; }
  body {
    font: 1.05rem/1.65 system-ui, sans-serif;
    margin: 0;
    padding: 1.25rem;
  }
  main {
    max-width: 38rem;
    margin: 5vh auto;
    padding: clamp(1rem, 4vw, 2rem);
    border: 1px solid #8888;
    border-radius: 1rem;
  }
  h1 { font-size: 1.5rem; line-height: 1.35; }
  pre {
    direction: ltr;
    text-align: left;
    background: #8882;
    padding: .75rem;
    border-radius: .5rem;
    overflow: auto;
  }
  button {
    font: inherit;
    margin: .35rem 0 .35rem .4rem;
    padding: .45rem .8rem;
    min-height: 44px;
    border: 1px solid #888;
    border-radius: .45rem;
    cursor: pointer;
  }
  button[value=apply] { background: #11644e; color: white; }
  a { color: LinkText; }
  a:focus-visible, button:focus-visible { outline: 3px solid #347ff0; outline-offset: 3px; }
`;
function page(title, body, status = 200, cookie) {
  const nonce = base64url(crypto.getRandomValues(new Uint8Array(18)));
  const headers = {
    ...CACHE, 'content-type': 'text/html; charset=utf-8', 'referrer-policy': 'strict-origin',
    'content-security-policy': "default-src 'none'; style-src 'nonce-" + nonce + "'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
    'x-frame-options': 'DENY',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()'
  };
  if (cookie) headers['set-cookie'] = cookie;
  const html = '<!doctype html><html lang="fa" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + escapeHtml(title) + ' | godpouri</title><style nonce="' + nonce + '">' + css + '</style>' +
    '<main><h1>' + escapeHtml(title) + '</h1>' + body + '</main></html>';
  return new Response(html, { status, headers });
}

const statusLink = '<p><a href="/">مشاهدهٔ وضعیت فایل</a></p>';
const cookieAttributes = '; Path=/review; Secure; HttpOnly; SameSite=Strict';

function decisionForm(csrf, confirmLabel) {
  return '<form method="post"><input type="hidden" name="csrf" value="' + escapeHtml(csrf) + '">' +
    '<button type="submit" name="decision" value="apply">' + escapeHtml(confirmLabel) + '</button>' +
    '<button type="submit" name="decision" value="cancel">لغو پیشنهاد</button></form>';
}

function formPage(review, csrf) {
  const shown = details(review.before, review.after);
  const body = '<p>فایل <code dir="ltr">' + escapeHtml(shown.file) + '</code></p>' +
    '<p>' + escapeHtml(shown.reason) + '</p><p>' + escapeHtml(shown.impact) + '</p>' +
    '<pre aria-label="مقدار فعلی و مقدار پیشنهادی">- ' + escapeHtml(shown.before) + '\n+ ' + escapeHtml(shown.after) + '</pre>' +
    '<p>برای نوشتن همین تغییر، دکمهٔ تأیید را بزن.</p>' +
    decisionForm(csrf, 'تأیید و اعمال تغییر') + statusLink;
  return page('بررسی تغییر فایل', body, 200, COOKIE + '=' + csrf + cookieAttributes + '; Max-Age=900');
}

async function readDecision(request, env, purpose, owner, id, cookieName) {
  const fetchSite = request.headers.get('sec-fetch-site');
  const origin = request.headers.get('origin');
  const referrer = request.headers.get('referer');
  if ((origin && origin !== 'null' && origin !== env.SITE_ORIGIN) ||
      (referrer && new URL(referrer).origin !== env.SITE_ORIGIN) ||
      fetchSite === 'cross-site' || fetchSite === 'same-site') return null;
  const raw = await readBody(request, 'application/x-www-form-urlencoded', 2048);
  const fields = new URLSearchParams(raw ?? '');
  // فرم هرکدوم از این فیلدها رو یک بار می‌فرسته. با دو مقدار، معلوم نیست کدوم تصمیم کاربر بوده.
  if (fields.getAll('decision').length !== 1 || fields.getAll('csrf').length !== 1) return null;
  const csrf = fields.get('csrf');
  const decision = fields.get('decision');
  if (!csrf || !['apply', 'cancel'].includes(decision)) return null;
  const prefix = cookieName + '=';
  const cookie = request.headers.get('cookie')?.split(';')
    .map(part => part.trim()).find(part => part.startsWith(prefix))?.slice(prefix.length);
  if (cookie !== csrf) return null;
  const proof = await verify(csrf, purpose, owner, env.APPROVAL_KEY);
  return proof?.id === id ? decision : null;
}

async function reviewPage(request, token, env) {
  const identity = await trustedOwner(request, env);
  const owner = identity ? await ownerBinding(identity, env.APPROVAL_KEY) : null;
  const review = owner ? await verify(token, 'review', owner, env.APPROVAL_KEY) : null;
  if (!review) return page('پیشنهاد در دسترس نیست', '<p>با حساب مالک وارد شو یا پیش‌نمایش تازه از چت بگیر.</p>', 403);
  const { state, etag } = await readState(env.BUCKET);
  if (state.revision !== review.revision || state.theme !== review.before || state.pending) {
    return page('این پیش‌نمایش دیگر معتبر نیست', '<p>برای ادامه از چت یک پیشنهاد تازه بگیر.</p>' + statusLink, 409);
  }
  if (request.method === 'GET') {
    const csrf = await signed({ purpose: 'csrf', owner, id: review.id, nonce: crypto.randomUUID(), until: review.until }, env.APPROVAL_KEY);
    return formPage(review, csrf);
  }
  if (request.method !== 'POST') return json({ error: 'Unsupported method' }, 405);
  const decision = await readDecision(request, env, 'csrf', owner, review.id, COOKIE);
  if (!decision) return page('تأیید معتبر دریافت نشد', '<p>صفحهٔ بررسی را دوباره باز کن.</p>', 403);
  const next = { ...state, revision: state.revision + 1 };
  if (decision === 'apply') {
    next.pending = { id: review.id, before: review.before, after: review.after, approvedAt: Date.now() };
  } else {
    next.last = { outcome: 'cancelled', id: review.id };
  }
  if (!await writeState(env.BUCKET, etag, next)) {
    return page('وضعیت هم‌زمان تغییر کرد', '<p>پیش‌نمایش تازه‌ای از چت بگیر.</p>' + statusLink, 409);
  }
  return page(decision === 'apply' ? 'تأیید ثبت شد' : 'پیشنهاد لغو شد',
    '<p role="status">' + escapeHtml(statusText(next)) + '</p>' + statusLink, 200, COOKIE + '=' + cookieAttributes + '; Max-Age=0');
}

async function hasBridgeAccess(request, env) {
  return sameBridgeKey(request.headers.get('x-demo-bridge'), bridgeKeyFor(env,'windows',request.headers.get('x-godpouri-key-slot')));
}

async function sameBridgeKey(given, expected) {
  if (![given, expected].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) return false;
  const hashes = await Promise.all([given, expected].map(value => crypto.subtle.digest('SHA-256', enc.encode(value))));
  const [receivedHash, expectedHash] = hashes.map(hash => new Uint8Array(hash));
  let different = 0;
  for (let i = 0; i < receivedHash.length; i++) different |= receivedHash[i] ^ expectedHash[i];
  return different === 0;
}

async function bridge(request, env) {
  if (!await hasBridgeAccess(request, env)) return json({ error: 'Unauthorized' }, 401);
  const { state, etag } = await readState(env.BUCKET);
  if (request.method === 'GET') {
    return json({ revision: state.revision, pending: validJob(state.pending) ? state.pending : null, last: state.last });
  }
  if (request.method !== 'POST') return json({ error: 'Unsupported method' }, 405);
  const receipt = await readJson(request);
  if (!receipt || receipt.revision !== state.revision || !Array.isArray(receipt.verification) || receipt.verification.length !== 1) {
    return json({ error: 'Invalid receipt' }, 400);
  }
  const readback = receipt.verification[0];
  if (!state.pending && state.last?.outcome === 'written' && state.last.id === receipt.id && readback === 'theme=' + state.theme + '\n') {
    return json({ ok: true });
  }
  if (!state.pending && state.last?.outcome === 'unconfirmed' && state.last.id === receipt.id &&
      THEMES.has(state.last.after) && readback === 'theme=' + state.last.after + '\n') {
    const next = { ...state, revision: state.revision + 1, theme: state.last.after, last: { outcome: 'written', id: receipt.id } };
    return await writeState(env.BUCKET, etag, next) ? json({ ok: true }) : json({ error: 'State changed' }, 409);
  }
  if (!validJob(state.pending) || state.pending.id !== receipt.id || readback !== 'theme=' + state.pending.after + '\n') {
    return json({ error: 'Readback does not match the approval' }, 409);
  }
  const next = { ...state, theme: state.pending.after, pending: null, last: { outcome: 'written', id: receipt.id } };
  return await writeState(env.BUCKET, etag, next) ? json({ ok: true }) : json({ error: 'State changed' }, 409);
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      if (url.origin !== env.SITE_ORIGIN) return json({ error: 'Unknown origin' }, 421);
      const pairing = /^\/bridge-handshake\/(windows|android)$/.exec(url.pathname);
      if (pairing && request.method === 'GET') {
        const challenge = url.searchParams.get('challenge');
        if (!/^[a-f0-9-]{36}$/.test(challenge ?? '')) return json({ error: 'Invalid challenge' }, 400);
        const slot = pairing[1] === 'windows' && url.searchParams.get('pair') === 'personal' ? 'personal' : 'primary';
        const key = bridgeKeyFor(env, pairing[1], slot);
        if (!digestPattern.test(key ?? '')) return json({ error: 'Device pairing is not configured' }, 503);
        const tag = slot === 'personal' ? 'windows-personal' : pairing[1];
        const message = ['godpouri-pair', tag, url.origin, challenge].join('\n');
        const mac = await crypto.subtle.sign('HMAC', await hmacKey(key), enc.encode(message));
        return json({ proof: base64url(new Uint8Array(mac)) });
      }
      if (url.pathname === '/mcp') {
        return request.method === 'POST' ? await mcp(request, env) : new Response(null, { status: 405, headers: { ...CACHE, allow: 'POST' } });
      }
      const bridgeRoutes = {
        '/bridge': 'windows', '/desktop-bridge': 'windows', '/android-bridge': 'android',
        '/device-bridge/windows': 'windows', '/device-bridge/android': 'android'
      };
      if (Object.hasOwn(bridgeRoutes, url.pathname)) {
        const refused = await deviceSession(request, bridgeRoutes[url.pathname], env);
        if (refused) return refused;
      }
      if (url.pathname === '/bridge') return await bridge(request, env);
      if (url.pathname === '/desktop-bridge') return await desktopBridge(request, env);
      if (url.pathname === '/android-bridge') return await androidBridge(request, env);
      const deviceRoute = /^\/device-bridge\/(windows|android)$/.exec(url.pathname);
      if (deviceRoute) return await deviceActionBridge(request, deviceRoute[1], env);
      const androidRoute = /^\/android-review\/([\w.-]+)$/.exec(url.pathname);
      if (androidRoute) return await androidReview(request, androidRoute[1], env);
      if (url.pathname === '/android-status' && request.method === 'GET') {
        if (!await trustedOwner(request, env)) return page('وضعیت گوشی', '<p>با حساب مالک وارد شو.</p>', 403);
        const status = androidStatus((await readAndroidState(env.BUCKET)).state);
        return page('وضعیت گوشی', '<p role="status">' + escapeHtml(status.message) + '</p>');
      }
      const desktopRoute = /^\/desktop-review\/([\w.-]+)$/.exec(url.pathname);
      if (desktopRoute) return await desktopReview(request, desktopRoute[1], env);
      if (url.pathname === '/desktop-status' && request.method === 'GET') {
        if (!await trustedOwner(request, env)) return page('وضعیت تغییر فایل ویندوز', '<p>با حساب مالک وارد شو.</p>', 403);
        const { state } = await readDesktopState(env.BUCKET);
        const status = desktopStatus(state);
        return page('وضعیت تغییر فایل ویندوز', (status.path ? '<p><code dir="ltr">' + escapeHtml(windowsPathLabel(status.root, status.path)) + '</code></p>' : '') +
          '<p role="status">' + escapeHtml(status.message) + '</p>' + desktopStatusLink);
      }
      const reviewRoute = /^\/review\/([\w.-]+)$/.exec(url.pathname);
      if (reviewRoute) return await reviewPage(request, reviewRoute[1], env);
      if (url.pathname === '/' && request.method === 'GET') {
        if (!await trustedOwner(request, env)) return page('godpouri', '<p>برای دیدن وضعیت با حساب مالک وارد شو.</p>', 403);
        const { state } = await readState(env.BUCKET);
        return page('وضعیت فایل آزمایشی', '<p lang="en" dir="ltr"><code>' + escapeHtml(FILE_NAME + ' · theme=' + state.theme) +
          '</code></p><p role="status">' + escapeHtml(statusText(state)) + '</p>');
      }
      return json({ error: 'Not found' }, 404);
    } catch {
      console.error('godpouri request failed');
      return json({ error: 'Request failed' }, 500);
    }
  }
};
