const DEVICE_ACTION_TTL = 5 * 60_000;
const DEVICE_RESULT_TTL = 10 * 60_000;
const TRANSFER_BYTES = 64 * 1024;
const fileActions = ['list', 'read', 'create', 'replace', 'copy', 'move', 'delete', 'mkdir'];
const deviceNames = ['windows', 'android'];
const deviceActionTools = new Set(['request_device_file_action', 'request_device_app', 'get_device_action', ...pathToolNames]);

function bridgeKeyFor(env, device, slot) {
  if (device === 'windows' && slot === 'personal') return env.WINDOWS_DESKTOP_PAIR_KEY;
  return device === 'windows' ? env.BRIDGE_KEY : env.ANDROID_BRIDGE_KEY;
}

function pairingConfigured(env, device) {
  return digestPattern.test(bridgeKeyFor(env, device) ?? '') ||
    (device === 'windows' && digestPattern.test(bridgeKeyFor(env, device, 'personal') ?? ''));
}

async function deviceStatusReply(env, device, lastChange, owner) {
  const [lease, pending] = await Promise.all([env.BUCKET.get('connection/' + device + '.json'), env.BUCKET.get(deviceSlot(device))]);
  const paired = pairingConfigured(env, device);
  const active = paired && lease && (await lease.json()).until > Date.now();
  const connection = !paired ? 'unconfigured' : active ? 'online' : 'offline';
  const messages = {
    unconfigured: 'کلید اتصال این دستگاه هنوز روی سایت تنظیم نشده.',
    online: 'پل دستگاه اخیراً به سایت وصل بوده.',
    offline: 'فعلاً اتصال فعالی از این دستگاه دیده نمی‌شود.'
  };
  const deviceTools = tools.filter(tool => deviceActionTools.has(tool.name)).map(tool => tool.name);
  const details = { ...lastChange, connection, serverVersion: SERVER_VERSION, deviceTools };
  const action = pending ? await pending.json() : null;
  if (action?.mode === 'path' && action.until > Date.now() && action.owner === await ownerBinding(owner, env.APPROVAL_KEY)) {
    const latest = { id:action.id, status:action.status };
    if (action.payload) {
      const job = await openPrivateJson(action.payload, env.APPROVAL_KEY, deviceSlot(device) + '/job/' + action.id);
      latest.operation = job.operation;
      if (job.path) latest.path = job.path;
    }
    if (action.result) {
      const value = await openPrivateJson(action.result, env.APPROVAL_KEY, deviceSlot(device) + '/result/' + action.id);
      for (const field of ['bytes','size','revision','committed','matches','replacements','code']) if (Object.hasOwn(value,field)) latest[field] = value[field];
    }
    details.lastPathAction = latest;
  }
  return reply(lastChange.message + '\n' + messages[connection], { structuredContent: details });
}

async function deviceSession(request, device, env) {
  const pairing = request.headers.get('x-godpouri-key-slot') === 'personal' && device === 'windows' ? 'personal' : 'primary';
  const key = bridgeKeyFor(env, device, pairing);
  const header = device === 'windows' ? 'x-demo-bridge' : 'x-godpouri-android';
  if (!await sameBridgeKey(request.headers.get(header), key)) return json({ error: 'Unauthorized' }, 401);
  const session = request.headers.get('x-godpouri-session');
  if (!/^[a-f0-9-]{36}$/.test(session ?? '')) return json({ error: 'Update the device bridge to 4.3' }, 428);
  const slot = 'connection/' + device + '.json';
  for (let attempt = 0; attempt < 3; attempt++) {
    const previous = await env.BUCKET.get(slot);
    const lease = previous ? await previous.json() : null;
    const now = Date.now();
    if (lease?.until > now && (lease.session !== session || (lease.pairing ?? 'primary') !== pairing)) return json({ error: 'Another device session is connected' }, 423);
    const pathVersion = bridgePathVersion(request);
    if (lease?.session === session && lease.until > now + 45_000 && lease.pathVersion === pathVersion) return null;
    if (await saveDeviceSlot(env.BUCKET, slot, previous, { session, pathVersion, pairing, until: now + 90_000 })) return null;
  }
  return json({ error: 'Device session is busy' }, 409);
}

function bridgePathVersion(request) {
  const version = request.headers.get('x-godpouri-path-version');
  if (version === '2') return 2;
  return version === '1' ? 1 : 0;
}

function neededPathVersion(operation) {
  return operation === 'count_matches' || operation === 'replace_all' ? 2 : 1;
}

function attendedTools() {
  const device = { type: 'string', enum: deviceNames };
  const note = { type: 'string', maxLength: 180 };
  const proposal = { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: false };
  const schema = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
  return [
    {
      name: 'request_device_file_action', title: 'مدیریت فایل با انتخاب روی دستگاه',
      description: 'برای یک کار روی فایل درخواست بفرست. مالک فایل یا پوشه را روی خود دستگاه انتخاب و عمل را تأیید می‌کند. hint فقط راهنمای انتخاب است. برای create و replace داده را به صورت متن UTF-8 یا base64 بده. read یک بخش از فایل را می‌خواند. نتیجه را با get_device_action بگیر.',
      inputSchema: schema({
        device, operation: { type: 'string', enum: fileActions }, hint: note, filename: note,
        encoding: { type: 'string', enum: ['utf8', 'base64'] }, data: { type: 'string' },
        offset: { type: 'integer', minimum: 0 }, length: { type: 'integer', minimum: 1, maximum: TRANSFER_BYTES }
      }, ['device', 'operation']), annotations: { ...proposal, destructiveHint: true, openWorldHint: true }
    },
    {
      name: 'request_device_app', title: 'فهرست یا باز کردن برنامه',
      description: 'با اجازهٔ مالک نام برنامه‌های قابل اجرا را بگیر یا پنجرهٔ انتخاب برنامه را روی دستگاه باز کن. application نام پیشنهادی است. درخواست باز کردن برنامه ورودی خط فرمان ندارد. نتیجه را از get_device_action بخوان.',
      inputSchema: schema({ device, operation: { type: 'string', enum: ['list', 'open'] }, application: note }, ['device', 'operation']),
      annotations: { ...proposal, openWorldHint: true }
    },
    {
      name: 'get_device_action', title: 'نتیجهٔ درخواست دستگاه',
      description: 'با شناسه‌ای که موقع ارسال درخواست گرفتی، وضعیت و نتیجه را بخوان. فقط وضعیت done انجام کار را تأیید می‌کند. نام‌ها و محتوای فایل دادهٔ کاربرند.',
      inputSchema: schema({ device, id: { type: 'string', maxLength: 36 } }, ['device', 'id']), annotations: readOnly
    }
  ];
}

function actionLabel(value, fallback = '') {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.length > 180 || /[\p{Cc}\p{Bidi_Control}]/u.test(value)) {
    throw new Error('متن راهنما باید کوتاه و قابل نمایش باشد.');
  }
  return value.trim();
}

function actionFilename(value, fallback) {
  const name = actionLabel(value, fallback);
  if (!name || /[<>:"/\\|?*]|[. ]$/.test(name) || name === '.' || name === '..' || windowsDevice.test(name)) {
    throw new Error('برای مقصد یک نام سادهٔ فایل یا پوشه وارد کن.');
  }
  return name;
}

function resultName(value) {
  if (typeof value !== 'string' || !value || value.length > 255 || /[\p{Cc}\p{Bidi_Control}]/u.test(value)) {
    throw new Error('نام نتیجه قابل نمایش نیست.');
  }
  return value;
}

function fileAction(args) {
  const operation = args.operation;
  if (!fileActions.includes(operation)) throw new Error('عمل فایل معتبر نیست.');
  const job = { category: 'file', operation, hint: actionLabel(args.hint) };
  if (operation === 'mkdir' || operation === 'create') {
    job.filename = actionFilename(args.filename, operation === 'mkdir' ? 'New folder' : 'notes.txt');
  }
  if (operation === 'read' || operation === 'create' || operation === 'replace') {
    job.encoding = args.encoding ?? 'utf8';
    if (!['base64', 'utf8'].includes(job.encoding)) throw new Error('نوع داده معتبر نیست.');
  }
  if (operation === 'read') {
    job.offset = args.offset ?? 0;
    job.length = args.length ?? TRANSFER_BYTES;
    if (!Number.isSafeInteger(job.offset) || job.offset < 0 || !Number.isSafeInteger(job.length) || job.length < 1 || job.length > TRANSFER_BYTES) {
      throw new Error('محدودهٔ خواندن فایل معتبر نیست.');
    }
  }
  if (operation === 'create' || operation === 'replace') {
    job.data = transferData(args.data, job.encoding);
  }
  return job;
}

function deviceSlot(device) {
  return 'attended/' + device + '.json';
}

function recentResults(record, includeCurrent = false) {
  const recent = (record?.recent ?? []).filter(item => item.until > Date.now());
  if (includeCurrent && record?.result && record.until > Date.now()) {
    const { id, owner, status, until, result } = record;
    recent.push({ id, owner, status, until, result });
  }
  return recent.slice(-4);
}

async function saveDeviceSlot(bucket, key, previous, record) {
  const options = previous ? { onlyIf: { etagMatches: previous.etag } } : firstWrite();
  return bucket.put(key, JSON.stringify(record), options);
}

async function readDeviceSlot(env, key) {
  let previous = await env.BUCKET.get(key);
  let record = previous ? await previous.json() : null;
  if (!record || (!record.payload && !record.result)) return { previous, record };
  const grace = record.status === 'claimed' ? DEVICE_RESULT_TTL : 0;
  if (record.until + grace > Date.now()) return { previous, record };
  const status = record.status === 'claimed' ? 'unknown' : 'expired';
  const tombstone = { id: record.id, owner: record.owner, status, until: record.until, recent:recentResults(record) };
  await saveDeviceSlot(env.BUCKET, key, previous, tombstone);
  previous = await env.BUCKET.get(key);
  record = previous ? await previous.json() : null;
  return { previous, record };
}

async function reserveDeviceAction(env, key, snapshot, request, mayWait) {
  const deadline = Math.min(request.until, Date.now() + 15_000);
  for (;;) {
    const { previous, record } = snapshot;
    const now = Date.now();
    const busy = (record?.status === 'waiting' && record.until > now) ||
      (record?.status === 'claimed' && record.until + DEVICE_RESULT_TTL > now);
    if (!busy) {
      const next = { ...request, recent: recentResults(record, true) };
      if (await saveDeviceSlot(env.BUCKET, key, previous, next)) return;
    }
    const sameSession = record?.owner === request.owner && record.mode === 'path' && record.session === request.session;
    if (!mayWait || (busy && !sameSession) || now >= deadline) {
      if (busy && sameSession) {
        throw new Error('درخواست تازه ثبت نشد. اول نتیجهٔ درخواست ' + record.id + ' را با get_device_action بگیر و بعد دوباره تلاش کن.');
      }
      throw new Error('درخواست دیگری روی دستگاه در جریان است. پس از دریافت نتیجه دوباره تلاش کن.');
    }
    // چت گاهی اول و آخر فایل رو با هم می‌خواد. خوندن‌ها نوبتی رد می‌شن تا رسید یک درخواست جای اون یکی رو نگیره.
    await new Promise(resolve => setTimeout(resolve, 650));
    snapshot = await readDeviceSlot(env, key);
  }
}

async function callDeviceAction(name, args, owner, env) {
  try {
    const device = args.device;
    if (!deviceNames.includes(device)) throw new Error('دستگاه را انتخاب کن.');
    if (name !== 'get_device_action' && !pairingConfigured(env, device)) {
      throw new Error('اول کلید اتصال این دستگاه را روی سایت تنظیم کن.');
    }
    const bucket = env.BUCKET;
    const key = deviceSlot(device);
    const snapshot = await readDeviceSlot(env, key);
    const { record } = snapshot;
    const ownerTag = await ownerBinding(owner, env.APPROVAL_KEY);
    if (name === 'get_device_action') {
      const found = record?.id === args.id ? record : recentResults(record).find(item => item.id === args.id);
      if (!found || found.owner !== ownerTag) throw new Error('این درخواست در دسترس نیست.');
      let status = found.status;
      if (found.until <= Date.now()) status = status === 'claimed' || status === 'unknown' ? 'unknown' : 'expired';
      const result = { device, id: found.id, status };
      if (found.until > Date.now() && found.result) {
        result.result = await openPrivateJson(found.result, env.APPROVAL_KEY, key + '/result/' + found.id);
      }
      const messages = {
        waiting: 'درخواست منتظر اتصال دستگاه است.', claimed: 'درخواست برای بررسی روی دستگاه تحویل شد.',
        expired: 'مهلت درخواست یا نگهداری نتیجه تمام شد.', unknown: 'نتیجه قطعی نیست. وضعیت را روی دستگاه بررسی کن.',
        cancelled: 'صاحب دستگاه درخواست را لغو کرد.', failed: 'دستگاه نتوانست کار را انجام دهد.', done: 'دستگاه انجام کار را تأیید کرد.'
      };
      const v = result.result;
      let summary = messages[status];
      if (v?.code) summary += '\n' + pathErrors[v.code];
      else if (v?.committed === true) {
        summary = 'فایل نوشته و بازخوانی شد. اندازهٔ نهایی ' + v.size + ' بایت است.';
        if (v.replacements !== undefined) summary += ' تعداد جایگزینی‌ها ' + v.replacements + ' بود.';
      }
      else if (v?.matches !== undefined) summary = 'عبارت در کل فایل ' + v.matches + ' بار پیدا شد.';
      else if (v?.transferId) summary = 'بخش فایل دریافت شد. بخش بعدی از بایت ' + v.nextOffset + ' شروع می‌شود.';
      else if (v?.cancelled) summary = 'انتقال نیمه‌تمام لغو شد.';
      else if (v?.folders) summary = v.folders.length ? 'پوشه‌ها و مجوزهای ثبت‌شده در نتیجه آمده‌اند.' : 'در گادپوری روی دستگاه، یک پوشهٔ خواندنی یا قابل ویرایش اضافه کن.';
      else if (v?.revision && v.bytes !== undefined) summary = v.bytes + ' بایت از فایل خوانده شد.' + (v.more ? ' ادامه از بایت ' + v.nextOffset + ' در دسترس است.' : '');
      else if (v) summary += '\n' + chatData(JSON.stringify(v));
      return reply(summary, { structuredContent: result });
    }
    let job;
    if (pathToolNames.includes(name)) {
      job = pathJob(name, args);
    } else if (name === 'request_device_app') {
      if (!['list', 'open'].includes(args.operation)) throw new Error('کار درخواستی برای برنامه معتبر نیست.');
      job = { category: 'app', operation: args.operation, application: actionLabel(args.application) };
    } else {
      job = fileAction(args);
    }
    const id = crypto.randomUUID();
    const until = Date.now() + DEVICE_ACTION_TTL;
    const payload = await sealPrivateJson(job, env.APPROVAL_KEY, key + '/job/' + id);
    let session;
    if (job.category === 'path') {
      const current = await env.BUCKET.get('connection/' + device + '.json');
      const lease = current ? await current.json() : null;
      if (!lease || lease.until <= Date.now()) throw new Error('دستگاه آفلاین است. گادپوری را روی دستگاه وصل کن و دوباره همان مسیر را بده.');
      const required = neededPathVersion(job.operation);
      if ((lease.pathVersion ?? 0) < required) {
        throw new Error(required === 2 ? 'برای شمارش و ویرایش گروهی، گادپوریِ دستگاه را به نسخهٔ ۴.۵ به‌روز کن.' : 'برای کار با مسیر، پل همین دستگاه را به نسخهٔ ۴.۴ به‌روز کن.');
      }
      session = lease.session;
    }
    const mayWait = name === 'read_device_path' || name === 'list_device_folders';
    await reserveDeviceAction(env, key, snapshot, {
      id, owner: ownerTag, session, mode: job.category, status: 'waiting', until, payload
    }, mayWait);
    if (job.category === 'path') {
      // اغلب پل در همین فراخوانی جواب می‌ده. برای فایل سنگین شناسه رو نگه دار که چت همون کار رو پیگیری کنه.
      for (let attempt = 0; attempt < 16; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 500));
        const latest = await bucket.get(key);
        const current = latest ? await latest.json() : null;
        if (!current) break;
        if ((current.id === id && !['waiting','claimed'].includes(current.status)) || recentResults(current).some(entry => entry.id === id)) {
          return callDeviceAction('get_device_action', { device, id }, owner, env);
        }
      }
      return reply('درخواست روی مسیر ثبت شد. نتیجهٔ همین شناسه را با get_device_action بگیر.', { structuredContent:{ device, id, status:'waiting', until } });
    }
    return reply('درخواست ثبت شد. انتخاب و تأیید روی دستگاه انجام می‌شود.', { structuredContent: { device, id, status: 'waiting', until } });
  } catch (error) {
    return fail(error instanceof Error ? error.message.slice(0, 220) : 'درخواست انجام نشد.');
  }
}

function cleanDeviceResult(job, body) {
  if (!['done', 'cancelled', 'failed', 'unknown'].includes(body.status)) return null;
  if (job.category === 'path') return cleanPathResult(job, body);
  if (body.status !== 'done') return { status: body.status };
  const value = body.result;
  if (!value || typeof value !== 'object') return null;
  if (job.category === 'file' && job.operation === 'list') {
    if (!Array.isArray(value.entries) || value.entries.length > 120) return null;
    const entries = [];
    for (const item of value.entries) {
      if (typeof item?.name !== 'string' || !['file', 'folder'].includes(item.kind)) return null;
      entries.push({ name: resultName(item.name), kind: item.kind });
    }
    return { entries, truncated: value.truncated === true };
  }
  if (job.category === 'app' && job.operation === 'list') {
    if (!Array.isArray(value.apps) || value.apps.length > 250) return null;
    return { apps: value.apps.map(app => actionLabel(app)), truncated: value.truncated === true };
  }
  if (typeof value.name !== 'string') return null;
  const name = resultName(value.name);
  if (job.category !== 'file' || job.operation !== 'read') return { name };
  if (typeof value.data !== 'string') return null;
  const raw = atob(value.data);
  if (btoa(raw) !== value.data || raw.length > job.length || !Number.isSafeInteger(value.size) || value.size < job.offset + raw.length) return null;
  const result = { name, size: value.size, offset: job.offset, bytes: raw.length, nextOffset: job.offset + raw.length };
  if (job.encoding === 'utf8') {
    try {
      const bytes = Uint8Array.from(raw, byte => byte.charCodeAt(0));
      result.text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      return result;
    } catch {
      // مرز برش ممکنه وسط یک حرف فارسی باشه. بایت اصلی رو نگه دار تا محتوای فایل عوض نشه.
    }
  }
  return { ...result, base64: value.data };
}

async function deviceActionBridge(request, device, env) {
  const admitted = device === 'windows' ? await hasBridgeAccess(request, env)
    : await sameBridgeKey(request.headers.get('x-godpouri-android'), env.ANDROID_BRIDGE_KEY);
  if (!admitted) return json({ error: 'Unauthorized' }, 401);
  if (request.method === 'HEAD') return new Response(null, { status:200, headers:CACHE });
  if (request.method === 'DELETE') {
    const key = 'connection/' + device + '.json';
    const previous = await env.BUCKET.get(key);
    const lease = previous ? await previous.json() : null;
    if (lease?.session !== request.headers.get('x-godpouri-session')) return json({ error:'Different device session' }, 409);
    const released = await saveDeviceSlot(env.BUCKET, key, previous, { ...lease, until:0 });
    return released ? json({ ok:true }) : json({ error:'Device session changed' }, 409);
  }
  const key = deviceSlot(device);
  const { previous, record } = await readDeviceSlot(env, key);
  if (request.method === 'GET') {
    if (!record || record.status !== 'waiting' || record.until <= Date.now()) return json({ job: null });
    const requestedId = new URL(request.url).searchParams.get('id');
    if (requestedId && requestedId !== record.id) return json({ job:null });
    const job = await openPrivateJson(record.payload, env.APPROVAL_KEY, key + '/job/' + record.id);
    if (job.category === 'path' && (bridgePathVersion(request) < neededPathVersion(job.operation) || record.session !== request.headers.get('x-godpouri-session'))) return json({ job:null });
    // حتی اگه جواب شبکه گم بشه، درخواست باز کردن برنامه یا تغییر فایل رو دوباره تحویل نده.
    const claimed = await saveDeviceSlot(env.BUCKET, key, previous, { ...record, status: 'claimed', session: request.headers.get('x-godpouri-session') });
    return json({ job: claimed ? { ...job, id: record.id, until: record.until } : null });
  }
  if (request.method !== 'POST') return json({ error: 'Unsupported method' }, 405);
  const body = await readJson(request, 300_000);
  if (!record || body?.id !== record.id) return json({ error: 'No matching request' }, 409);
  if (record.until + DEVICE_RESULT_TTL <= Date.now()) return json({ error: 'Receipt window closed' }, 409);
  if (record.session !== request.headers.get('x-godpouri-session')) return json({ error: 'Different device session' }, 409);
  if (record.status !== 'claimed') {
    if (record.status === body.status && record.receiptHash === await desktopHash(JSON.stringify(body))) return json({ ok: true });
    return json({ error: 'Request already settled' }, 409);
  }
  const job = await openPrivateJson(record.payload, env.APPROVAL_KEY, key + '/job/' + record.id);
  const result = cleanDeviceResult(job, body);
  if (!result) return json({ error: 'Invalid device result' }, 400);
  const next = {
    id: record.id, owner: record.owner, session: record.session, mode:record.mode, status: body.status, until: Date.now() + DEVICE_RESULT_TTL,
    recent:recentResults(record),
    receiptHash: await desktopHash(JSON.stringify(body)), result: await sealPrivateJson(result, env.APPROVAL_KEY, key + '/result/' + record.id)
  };
  return await saveDeviceSlot(env.BUCKET, key, previous, next) ? json({ ok: true }) : json({ error: 'State changed' }, 409);
}
