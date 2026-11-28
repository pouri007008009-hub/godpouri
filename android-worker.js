const ANDROID_QUEUE = 'android/request/';
const ANDROID_STATE = 'android/approval.json';
const ANDROID_REVIEW = 'android-review';
const ANDROID_CSRF = 'android-csrf';
const ANDROID_COOKIE = '__Secure-godpouri-android';
const ANDROID_COOKIE_ATTRS = '; Path=/android-review; Secure; HttpOnly; SameSite=Strict';
const androidActions = new Map([
  ['list_android_files', 'list'],
  ['preview_android_move', 'move'],
  ['preview_android_delete', 'delete'],
  ['android_change_status', 'status']
]);

function androidTools() {
  const path = { type: 'string', maxLength: 220, description: 'مسیر نسبی در پوشه‌ای که کاربر روی گوشی انتخاب کرده است.' };
  const reason = { type: 'string', minLength: 1, maxLength: 220 };
  const tool = (name, title, description, properties, required = []) => ({
    name, title, description, annotations: readOnly,
    inputSchema: { type: 'object', properties, required, additionalProperties: false }
  });
  const review = 'فقط پیش‌نمایش می‌سازد. مسیر، دلیل و نتیجه را بگو، لینک review_url را با عنوان «بررسی و تأیید» نمایش بده و منتظر تصمیم کاربر بمان.';
  return [
    tool('list_android_files', 'فایل‌های گوشی اندروید', 'نام فایل‌ها و پوشه‌ها را از پوشهٔ مجاز روی گوشی بخوان. پوشهٔ خالی یعنی خود پوشهٔ مجاز.', { folder: path }),
    tool('preview_android_move', 'پیش‌نمایش جابه‌جایی فایل گوشی', 'یک فایل را به یک زیرپوشهٔ موجود در محدودهٔ مجاز منتقل می‌کند. ' + review,
      { path, destination_folder: path, reason }, ['path', 'destination_folder', 'reason']),
    tool('preview_android_delete', 'پیش‌نمایش حذف دائمی فایل گوشی', 'حذف دائمی یک فایل اندروید. از کاربر دربارهٔ فایل دقیق مطمئن شو و بگو حذف قابل‌بازگشت نیست. ' + review,
      { path, reason }, ['path', 'reason']),
    tool('android_change_status', 'وضعیت درخواست گوشی', 'وضعیت اتصال اندروید، ابزارهای این نسخه و رسید آخرین عمل را بخوان. done یعنی گوشی عملیات را پس از بررسی دوباره تأیید کرده است.', {})
  ];
}

function androidStatus(state) {
  const item = state.pending ?? state.last;
  if (!item) return { status: 'initial', message: 'هنوز عملی برای گوشی تأیید نشده است.' };
  const status = state.pending ? 'pending' : item.status;
  const message = {
    pending: 'تأیید ثبت شد و منتظر پاسخ گوشی است.',
    done: 'گوشی انجام عملیات را پس از بررسی دوباره تأیید کرد.',
    cancelled: 'درخواست لغو شد.',
    failed: item.error,
    unknown: item.error ?? 'رسید قطعی نرسید. وضعیت فایل را روی گوشی بررسی کن.'
  }[status];
  return { status, action: item.action, path: item.path, message, ...(item.target ? { target: item.target } : {}) };
}

async function readAndroidState(bucket) {
  const current = await readDesktopState(bucket, ANDROID_STATE);
  const job = current.state.pending;
  if (!job || job.until > Date.now()) return current;
  const { id, path, action, target } = job;
  // اگه گوشی کار رو گرفته، نرسیدن رسید بهمون نمی‌گه فایل الان کجاست.
  const error = job.claimedAt ? 'رسید گوشی نرسید. وضعیت فایل را روی گوشی بررسی کن.' : 'گوشی در مهلت تأیید وصل نشد.';
  const last = { id, path, action, target, claimedAt: job.claimedAt, claimedSession: job.claimedSession, status: job.claimedAt ? 'unknown' : 'failed', error };
  await writeDesktopState(bucket, current.etag, { ...current.state, pending: null, last }, ANDROID_STATE);
  return readDesktopState(bucket, ANDROID_STATE);
}

async function callAndroidTool(name, args, owner, env) {
  try {
    const action = androidActions.get(name);
    if (action === 'status') {
      const result = androidStatus((await readAndroidState(env.BUCKET)).state);
      return await deviceStatusReply(env, 'android', result, owner);
    }
    if (!digestPattern.test(bridgeKeyFor(env, 'android') ?? '')) throw new Error('همراه اندروید هنوز برای این Site تنظیم نشده است.');
    if (action === 'list') {
      const path = desktopRelative(args.folder, true);
      const result = await localRead(env, { kind: 'list', path }, ANDROID_QUEUE);
      return reply(JSON.stringify(result), { structuredContent: result });
    }
    const path = desktopRelative(args.path);
    if (action === 'move' && typeof args.destination_folder !== 'string') throw new Error('پوشهٔ مقصد لازم است.');
    const destination = action === 'move' ? desktopRelative(args.destination_folder, true) : null;
    const itemName = path.split('/').at(-1);
    let target = null;
    if (action === 'move') target = destination ? destination + '/' + itemName : itemName;
    if (target) desktopRelative(target);
    if (target === path) throw new Error('پوشهٔ مقصد باید با پوشهٔ فعلی فرق داشته باشد.');
    if (typeof args.reason !== 'string' || !args.reason.trim() || args.reason.length > 220 || ambiguousDisplay.test(args.reason)) throw new Error('یک دلیل کوتاه و خوانا وارد کن.');
    const { state } = await readAndroidState(env.BUCKET);
    if (state.pending) throw new Error('نتیجهٔ درخواست قبلی گوشی هنوز آماده نیست.');
    const inspected = await localRead(env, { kind: 'inspect', action, path, destination }, ANDROID_QUEUE);
    const proposal = {
      id: crypto.randomUUID(), owner: await ownerBinding(owner, env.APPROVAL_KEY), revision: state.revision,
      path, action, destination, target, size: inspected.size, sourceStamp: inspected.sourceStamp,
      destinationStamp: inspected.destinationStamp, reason: args.reason.trim(), until: Date.now() + 10 * 60_000
    };
    const token = await sealDesktopProposal(proposal, env.APPROVAL_KEY, ANDROID_REVIEW);
    const review_url = new URL('/android-review/' + token, env.SITE_ORIGIN).href;
    const summary = { action, path, target, size: proposal.size, reason: proposal.reason, review_url };
    const effect = target ? 'مقصد ' + target : 'حذف دائمی است و به سطل زباله نمی‌رود.';
    return reply([chatData(['فایل اندروید ' + path, effect, proposal.reason].join('\n')), '[بررسی و تأیید](' + review_url + ')'].join('\n'), { structuredContent: summary });
  } catch (error) {
    return fail(error instanceof Error ? error.message.slice(0, 240) : 'درخواست گوشی انجام نشد.');
  }
}

const androidStatusLink = '<p><a href="/android-status">دیدن وضعیت گوشی</a></p>';
async function androidReview(request, token, env) {
  const identity = await trustedOwner(request, env);
  const owner = identity ? await ownerBinding(identity, env.APPROVAL_KEY) : null;
  const proposal = owner ? await openDesktopProposal(token, owner, env.APPROVAL_KEY, ANDROID_REVIEW) : null;
  if (!proposal) return page('پیشنهاد گوشی در دسترس نیست', '<p>با حساب مالک وارد شو و پیشنهاد تازه بگیر.</p>', 403);
  const { state, etag } = await readAndroidState(env.BUCKET);
  if (state.pending || proposal.revision !== state.revision) return page('پیشنهاد دیگر معتبر نیست', androidStatusLink, 409);
  if (request.method === 'GET') {
    const csrf = await signed({ purpose: ANDROID_CSRF, owner, id: proposal.id, nonce: crypto.randomUUID(), until: proposal.until }, env.APPROVAL_KEY);
    const moving = proposal.action === 'move';
    const title = moving ? 'جابه‌جایی فایل روی گوشی' : 'حذف دائمی فایل از گوشی';
    const effect = moving ? '<p>مقصد <code dir="ltr">' + escapeHtml(proposal.target) + '</code></p>'
      : '<p><strong>این حذف قابل‌بازگشت نیست.</strong></p>';
    const html = '<p>فایل <code dir="ltr">' + escapeHtml(proposal.path) + '</code></p>' + effect +
      '<p>اندازه ' + escapeHtml(proposal.size) + ' بایت</p><p>' + escapeHtml(proposal.reason) + '</p>' +
      decisionForm(csrf, moving ? 'تأیید جابه‌جایی' : 'تأیید حذف دائمی');
    return page(title, html + androidStatusLink, 200, ANDROID_COOKIE + '=' + csrf + ANDROID_COOKIE_ATTRS + '; Max-Age=600');
  }
  if (request.method !== 'POST') return json({ error: 'Unsupported method' }, 405);
  const decision = await readDecision(request, env, ANDROID_CSRF, owner, proposal.id, ANDROID_COOKIE);
  if (!decision) return page('تأیید معتبر نرسید', '<p>صفحهٔ بررسی را دوباره باز کن.</p>', 403);
  const { id, action, path, destination, target, sourceStamp, destinationStamp } = proposal;
  const next = { ...state, revision: state.revision + 1 };
  if (decision === 'apply') {
    next.pending = { id, action, path, destination, target, sourceStamp, destinationStamp, kind: 'apply', until: Date.now() + 3 * 60_000 };
  } else {
    next.last = { id, action, path, target, status: 'cancelled' };
  }
  if (!await writeDesktopState(env.BUCKET, etag, next, ANDROID_STATE)) return page('وضعیت هم‌زمان تغییر کرد', androidStatusLink, 409);
  return page(decision === 'apply' ? 'تأیید ثبت شد' : 'پیشنهاد لغو شد',
    '<p role="status">' + escapeHtml(androidStatus(next).message) + '</p>' + androidStatusLink, 200,
    ANDROID_COOKIE + '=' + ANDROID_COOKIE_ATTRS + '; Max-Age=0');
}

async function saveAndroidReceipt(request, env) {
  const bucket = env.BUCKET;
  const body = await readJson(request, 36000);
  if (!body || !desktopId.test(body.id ?? '')) return json({ error: 'Invalid Android receipt' }, 400);
  if (body.kind === 'apply') {
    const { state, etag } = await readDesktopState(bucket, ANDROID_STATE);
    const pending = state.pending;
    const receiptSession = (pending ?? state.last)?.claimedSession;
    if (receiptSession && receiptSession !== request.headers.get('x-godpouri-session')) return json({ error: 'Different device session' }, 409);
    const done = body.verified === true && !body.error;
    const outcome = done ? 'done' : body.uncertain ? 'unknown' : 'failed';
    const late = !pending && state.last?.id === body.id && state.last.status === 'unknown' && state.last.claimedAt;
    if (!pending && !late && state.last?.id === body.id && state.last.status === outcome) return json({ ok: true });
    if (!late && (!pending?.claimedAt || pending.id !== body.id)) return json({ error: 'No matching Android operation' }, 409);
    const { id, action, path, target, claimedSession } = pending ?? state.last;
    const last = { id, action, path, target, claimedSession, status: outcome,
      ...(done ? {} : { error: String(body.error || 'گوشی انجام عملیات را تأیید نکرد.').slice(0, 240) }) };
    return await writeDesktopState(bucket, etag, { ...state, pending: null, last }, ANDROID_STATE)
      ? json({ ok: true }) : json({ error: 'Android status changed' }, 409);
  }
  const key = ANDROID_QUEUE + body.id + '.json';
  const obj = await bucket.get(key);
  if (!obj) return json({ error: 'Android request expired' }, 409);
  const job = await obj.json();
  if (job.result || job.sealedResult || job.kind !== body.kind || job.until <= Date.now()) return json({ error: 'Android request expired' }, 409);
  let result;
  if (body.error) result = { error: String(body.error).slice(0, 220) };
  else if (job.kind === 'list' && Array.isArray(body.entries) && body.entries.length <= 60) {
    const entries = body.entries.map(item => {
      const name = desktopRelative(item?.name);
      if (name.includes('/') || !['file', 'folder'].includes(item.kind)) throw new Error('Invalid Android listing');
      return { name, kind: item.kind };
    });
    result = { folder: job.path, entries, truncated: body.truncated === true, source: 'android' };
  } else if (job.kind === 'inspect' && digestPattern.test(body.sourceStamp ?? '') &&
      (job.action !== 'move' || digestPattern.test(body.destinationStamp ?? '')) && Number.isSafeInteger(body.size) && body.size >= 0) {
    result = { sourceStamp: body.sourceStamp, destinationStamp: body.destinationStamp, size: body.size };
  } else return json({ error: 'Invalid Android readback' }, 400);
  const sealedResult = await sealPrivateJson(result, env.APPROVAL_KEY, key);
  return await bucket.put(key, JSON.stringify({ ...job, sealedResult }), { onlyIf: { etagMatches: obj.etag } })
    ? json({ ok: true }) : json({ error: 'Android read already completed' }, 409);
}

async function androidBridge(request, env) {
  if (!await sameBridgeKey(request.headers.get('x-godpouri-android'), env.ANDROID_BRIDGE_KEY)) return json({ error: 'Unauthorized' }, 401);
  const bucket = env.BUCKET;
  if (request.method === 'POST') return saveAndroidReceipt(request, env);
  if (request.method !== 'GET') return json({ error: 'Unsupported method' }, 405);
  const jobs = await queuedReads(bucket, ANDROID_QUEUE);
  const { state, etag } = await readAndroidState(bucket);
  const job = state.pending;
  if (job && job.until > Date.now() && !job.claimedAt) {
    // اول تحویل رو ثبت کن، بعد جواب گوشی رو بده. دو بار سر زدن به صف نباید دو بار اجازهٔ حذف بده.
    const next = { ...state, pending: { ...job, claimedAt: Date.now(), claimedSession: request.headers.get('x-godpouri-session') } };
    if (await writeDesktopState(bucket, etag, next, ANDROID_STATE)) jobs.unshift(job);
  }
  return json({ jobs });
}
