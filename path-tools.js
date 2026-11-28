const pathToolNames = ['list_device_folders', 'read_device_path', 'write_device_path'];
const pathErrors = {
  permission: 'این مسیر مجوز لازم را ندارد. در گادپوریِ دستگاه، پوشه را برای خواندن یا ویرایش اضافه کن.',
  ambiguous: 'چند پوشه مجاز است. مسیر کامل فایل را بده یا اول list_device_folders را بگیر.',
  missing: 'فایل یا پوشهٔ والد در مسیر داده‌شده پیدا نشد.',
  exists: 'فایلی با این نام وجود دارد. برای تغییرش اول نسخهٔ فعلی را بخوان.',
  changed: 'فایل از آخرین خواندن تغییر کرده. نسخهٔ تازه را بخوان و تغییر را روی آن انجام بده.',
  match: 'عبارت قبلی باید دقیقاً یک بار در فایل باشد. چند کلمهٔ اطراف آن را هم بده.',
  count: 'تعداد تطابق‌ها با درخواست یکی نیست. با countText دوباره بشمار. این ویرایش ثبت نشد.',
  transfer: 'شناسه، مسیر یا جای بخش با انتقال جاری نمی‌خواند. nextOffset و transferId آخرین رسید را بررسی کن.',
  busy: 'یک انتقال نیمه‌تمام روی دستگاه هست. آن را تمام یا لغو کن.',
  io: 'دستگاه نتوانست فایل را باز یا نتیجه را تأیید کند. مجوز، فضای آزاد و اتصال را بررسی کن.'
};

function pathTools() {
  const device = { type: 'string', enum: deviceNames };
  const path = { type: 'string', minLength: 1, maxLength: 1024, description: 'مسیر کامل روی دستگاه، یا مسیر نسبی وقتی فقط یک پوشه مجاز است.' };
  const revision = { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'اثر انگشت آخرین خواندن فایل.' };
  const encoding = { type: 'string', enum: ['utf8', 'base64'] };
  const offset = { type: 'integer', minimum: 0 };
  const schema = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
  return [
    { name: 'list_device_folders', title: 'پوشه‌های مجاز من', description: 'مسیر پوشه‌هایی که مالک قبلاً روی دستگاه اجازه داده و سطح خواندن یا ویرایش هرکدام را نشان بده.',
      inputSchema: schema({ device }, ['device']), annotations: readOnly },
    { name: 'read_device_path', title: 'خواندن فایل با مسیر در چت',
      description: 'فایلِ مسیر داده‌شده را از پوشهٔ مجاز بخوان. برای ادامه از nextOffset و revision استفاده کن. length صفر اندازه و نسخه را می‌دهد. برای شمردن یک عبارت در سراسر فایل، فقط countText را همراه مسیر بده. پاسخ matches و revision برای ویرایش گروهی قابل استفاده است. در وضعیت waiting یا claimed نتیجهٔ همان شناسه را با get_device_action بگیر.',
      inputSchema: schema({
        device, path, offset, length: { type: 'integer', minimum: 0, maximum: TRANSFER_BYTES },
        revision, encoding, countText: { type: 'string', minLength: 1, description: 'عبارت دقیق، با احتساب فاصله و نیم‌فاصله' }
      }, ['device', 'path']), annotations: readOnly },
    { name: 'write_device_path', title: 'ویرایش فایل با مسیر در چت',
      description: 'edit برای یک تطابق یکتا است. برای تغییر همهٔ تکرارهای یک عبارت، ابتدا read_device_path را با countText بگیر. سپس replace_all را با before، after، expectedMatches و همان revision بفرست. شمارش روی کل فایل و بدون هم‌پوشانی است. create فایل تازه می‌سازد و replace با revision کل فایل را جایگزین می‌کند. محتوای بزرگ را در بخش‌های ۶۴ کیبی‌بایتی با final=false، transferId و nextOffset بفرست. آخرین بخش final=true دارد. برای لغو انتقال cancel را با شناسه و مسیر بده. در وضعیت waiting یا claimed نتیجهٔ همان شناسه را بگیر. رسید committed=true ثبت و بازخوانی فایل را تأیید می‌کند.',
      inputSchema: schema({
        device, path, operation: { type: 'string', enum: ['edit', 'replace_all', 'create', 'replace', 'cancel'] },
        before: { type: 'string' }, after: { type: 'string' }, expectedMatches: { type: 'integer', minimum: 1 },
        revision, encoding, data: { type: 'string' }, transferId: { type: 'string', format: 'uuid' }, offset, final: { type: 'boolean' }
      }, ['device','path','operation']),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: false } }
  ];
}

function transferData(value, encoding) {
  if (typeof value !== 'string') throw new Error('محتوای فایل را وارد کن.');
  if (encoding === 'base64') {
    let raw;
    try { raw = atob(value); } catch { throw new Error('محتوای Base64 معتبر نیست.'); }
    if (btoa(raw) !== value) throw new Error('محتوای Base64 معتبر نیست.');
    if (raw.length > TRANSFER_BYTES) throw new Error('این محتوا را با write_device_path در چند بخش بفرست.');
    return value;
  }
  if (encoding !== 'utf8') throw new Error('نوع داده باید utf8 یا base64 باشد.');
  const bytes = enc.encode(value);
  if (new TextDecoder('utf-8',{ignoreBOM:true}).decode(bytes) !== value) throw new Error('برای بایت‌های غیرمتنی از base64 استفاده کن.');
  if (bytes.length > TRANSFER_BYTES) throw new Error('این محتوا را با write_device_path در چند بخش بفرست.');
  return base64url(bytes).replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(bytes.length / 3) * 4, '=');
}

function pathJob(name, args) {
  if (name === 'list_device_folders') return { category:'path', operation:'folders' };
  if (typeof args.path !== 'string' || !args.path.trim() || args.path.length > 1024 || /[\p{Cc}\p{Bidi_Control}]/u.test(args.path)) throw new Error('مسیر کامل یا نسبی فایل را وارد کن.');
  const job = { category:'path', operation:name === 'read_device_path' ? 'read' : args.operation, path:args.path };
  if (args.revision !== undefined) {
    if (!digestPattern.test(args.revision)) throw new Error('revision را از پاسخ خواندن فایل بردار.');
    job.revision = args.revision;
  }
  const offset = args.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('جای شروع بخش معتبر نیست.');
  if (name === 'read_device_path' && args.countText !== undefined) {
    if (typeof args.countText !== 'string' || !args.countText) throw new Error('عبارتی را که می‌خواهی بشماری بنویس.');
    if (args.offset !== undefined || args.length !== undefined || args.encoding !== undefined) throw new Error('برای شمارش در کل فایل، فقط مسیر، عبارت و در صورت نیاز revision را بده.');
    return { ...job, operation: 'count_matches', before: transferData(args.countText, 'utf8') };
  }
  if (name === 'read_device_path') {
    const length = args.length ?? TRANSFER_BYTES;
    if (!Number.isSafeInteger(length) || length < 0 || length > TRANSFER_BYTES) throw new Error('برای خواندن ادامهٔ فایل از nextOffset استفاده کن.');
    const encoding = args.encoding ?? 'utf8';
    if (!['utf8','base64'].includes(encoding)) throw new Error('نوع داده معتبر نیست.');
    return { ...job, offset, length, encoding };
  }
  if (job.operation === 'edit' || job.operation === 'replace_all') {
    if (typeof args.before !== 'string' || !args.before || typeof args.after !== 'string' || args.after === args.before) throw new Error('عبارت قبلی و متن جایگزین را بده.');
    if (job.operation === 'replace_all') {
      // نتیجهٔ شمارش رو به همون نسخه گره بزن. ممکنه کاربر بین دو پیام فایل رو توی ادیتورش ذخیره کنه.
      if (!job.revision || !Number.isSafeInteger(args.expectedMatches) || args.expectedMatches < 1)
        throw new Error('اول عبارت قبلی را با countText بشمار. سپس revision و تعداد دقیق expectedMatches را بده.');
      job.expectedMatches = args.expectedMatches;
    }
    return { ...job, before:transferData(args.before, 'utf8'), after:transferData(args.after, 'utf8') };
  }
  if (!['create','replace','cancel'].includes(job.operation)) throw new Error('عمل فایل معتبر نیست.');
  if (args.transferId !== undefined) {
    if (typeof args.transferId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(args.transferId)) throw new Error('شناسهٔ انتقال معتبر نیست.');
    job.transferId = args.transferId;
  }
  if (job.operation === 'cancel') {
    if (!job.transferId) throw new Error('شناسهٔ انتقال را وارد کن.');
    return job;
  }
  if (job.operation === 'replace' && !job.revision) throw new Error('اول read_device_path را اجرا کن. length صفر هم نسخهٔ لازم را برمی‌گرداند.');
  if (!job.transferId && offset !== 0) throw new Error('بخش اول از صفر شروع می‌شود.');
  if (args.final !== undefined && typeof args.final !== 'boolean') throw new Error('مقدار final معتبر نیست.');
  const data = transferData(args.data, args.encoding ?? 'utf8');
  if (!data && args.final === false) throw new Error('بخش میانی خالی است.');
  return { ...job, offset, final:args.final !== false, data };
}

function cleanPathResult(job, body) {
  if (body.status !== 'done') return { code: Object.hasOwn(pathErrors, body.code) ? body.code : 'io' };
  const v = body.result;
  if (!v || typeof v !== 'object') return null;
  if (job.operation === 'folders') {
    if (!Array.isArray(v.folders) || v.folders.length > 64) return null;
    const folders = [];
    for (const item of v.folders) {
      if (typeof item?.path !== 'string' || item.path.length > 1024 || /[\p{Cc}\p{Bidi_Control}]/u.test(item.path) || typeof item.writable !== 'boolean') return null;
      folders.push({ path:item.path, writable:item.writable });
    }
    return { folders };
  }
  if (job.operation === 'count_matches' || job.operation === 'read') {
    if (typeof v.revision !== 'string' || !digestPattern.test(v.revision) || (job.revision && job.revision !== v.revision)) return null;
    if (!Number.isSafeInteger(v.size) || v.size < 0) return null;
  }
  if (job.operation === 'count_matches') {
    const width = atob(job.before).length;
    if (!Number.isSafeInteger(v.matches) || v.matches < 0 || v.matches > Math.floor(v.size / width)) return null;
    return { matches: v.matches, size: v.size, revision: v.revision };
  }
  if (job.operation === 'read') {
    const result = cleanDeviceResult({ ...job, category:'file' }, { status:'done', result:v });
    if (!result || result.bytes !== Math.min(job.length, v.size - job.offset)) return null;
    if (result?.base64 && job.encoding === 'utf8' && result.nextOffset < result.size) {
      const bytes = Uint8Array.from(atob(result.base64), char => char.charCodeAt(0));
      for (let tail = 1; tail <= 3 && tail < bytes.length; tail++) {
        const lead = bytes[bytes.length - tail];
        const width = lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
        if (width <= tail || !bytes.subarray(bytes.length-tail+1).every(b => (b & 0xc0) === 0x80)) continue;
        try {
          result.text = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,bytes.length-tail));
          delete result.base64;
          result.bytes -= tail; result.nextOffset -= tail;
          break;
        } catch { break; }
      }
    }
    return result && { ...result, revision:v.revision, more:result.nextOffset < result.size };
  }
  if (job.operation === 'cancel') return v.cancelled === true ? { cancelled:true, committed:false } : null;
  if (v.committed === true && (job.operation === 'edit' || job.operation === 'replace_all' || job.final)) {
    if (typeof v.revision !== 'string' || !digestPattern.test(v.revision) || !Number.isSafeInteger(v.size) || v.size < 0) return null;
    const receipt = { committed: true, size: v.size, revision: v.revision };
    if (job.operation === 'replace_all') {
      if (v.replacements !== job.expectedMatches || v.revision === job.revision) return null;
      receipt.replacements = v.replacements;
    }
    return receipt;
  }
  if (job.final === false && v.committed === false && /^[0-9a-f-]{36}$/.test(v.transferId ?? '') && v.nextOffset === job.offset + atob(job.data).length) return { committed:false, transferId:v.transferId, nextOffset:v.nextOffset };
  return null;
}
