import { lstat, realpath, mkdtemp, open, unlink, rmdir, mkdir, readdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { win32 as path, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { runWindowsScript } from './windows-native.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const helper = new URL('./windows-path.ps1', import.meta.url);
const chunkSize = 65536;
const inside = (root, target) => {
  const part = path.relative(root, target);
  return part === '' || (!part.startsWith('..' + path.sep) && part !== '..' && !path.isAbsolute(part));
};

function validateParts(value) {
  if (typeof value !== 'string' || !value || value.length > 1024 || /[\p{Cc}\p{Bidi_Control}]/u.test(value) || /^[\\/]{2}/.test(value)) throw Error('permission');
  const parts = value.replace(/^[a-z]:[\\/]/i, '').split(/[\\/]/);
  if (parts.some(n => !n || n.startsWith('.') || n.endsWith('.') || n.endsWith(' ') || /[:<>|?*"~]/.test(n) ||
    /^(?:con|prn|nul|aux|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(n) ||
    /^(?:AppData|Windows|ProgramData|Program Files(?: \(x86\))?|Startup|System Volume Information|\$Recycle\.Bin)$/i.test(n))) throw Error('permission');
}

function protectedPath(target) {
  const protectedFolders = [here, process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData,
    process.env.APPDATA, process.env.LOCALAPPDATA].filter(Boolean);
  return protectedFolders.some(folder => inside(folder, target));
}

export async function loadPathGrants(config) {
  if (!Array.isArray(config) || config.length > 64) throw Error('Invalid folder grants');
  const grants = [];
  for (const entry of config) {
    validateParts(entry.path);
    if (!/^[a-z]:[\\/]/i.test(entry.path) || typeof entry.writable !== 'boolean' || !/^\d+:\d+$/.test(entry.identity ?? '')) throw Error('Invalid folder grant');
    const folder = path.resolve(entry.path);
    if (inside(folder, homedir()) || protectedPath(folder)) throw Error('Choose a personal document or project folder');
    const info = await lstat(folder, { bigint:true });
    if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(folder)).toLowerCase() !== folder.toLowerCase() ||
        entry.identity !== String(info.dev) + ':' + String(info.ino)) throw Error('The granted folder moved. Select it again.');
    if (grants.some(g => g.folder.toLowerCase() === folder.toLowerCase())) throw Error('Duplicate folder grant');
    grants.push({ folder, writable:entry.writable, volume:String(info.dev), inode:String(info.ino) });
  }
  return grants.sort((a,b) => b.folder.length - a.folder.length);
}

function targetFor(grants, supplied, write) {
  validateParts(supplied);
  let target;
  if (/^[a-z]:[\\/]/i.test(supplied)) target = path.resolve(supplied);
  else {
    if (path.isAbsolute(supplied) || grants.length !== 1) throw Error(grants.length > 1 ? 'ambiguous' : 'permission');
    target = path.join(grants[0].folder, supplied);
  }
  const grant = grants.find(g => inside(g.folder, target));
  if (!grant || target.toLowerCase() === grant.folder.toLowerCase() || (write && !grant.writable) || protectedPath(target)) throw Error('permission');
  if (write && (/\.(?:exe|dll|com|sys|msi|lnk|url|scf|scr)$/i.test(target) || path.basename(target).toLowerCase() === 'autorun.inf')) throw Error('permission');
  return { target, root:grant.folder, volume:grant.volume, inode:grant.inode };
}

async function transferCache() {
  const base = join(await realpath(tmpdir()), 'godpouri-private-transfers');
  await mkdir(base, { recursive:true, mode:0o700 });
  const info = await lstat(base);
  if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(base)).toLowerCase() !== base.toLowerCase()) throw Error('Unsafe transfer cache');
  const cutoff = Date.now() - 24 * 60 * 60_000;
  // بعد از خاموشی ناگهانی فقط فایل‌های موقت خود پل رو جمع کن. نشستِ تازه هنوز ممکنه مشغول نوشتن باشه.
  for (const entry of await readdir(base, { withFileTypes:true })) {
    if (!entry.isDirectory() || !/^session-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
    const folder = join(base, entry.name);
    try {
      const state = await lstat(folder);
      if (state.mtimeMs >= cutoff || state.isSymbolicLink() || (await realpath(folder)).toLowerCase() !== folder.toLowerCase()) continue;
      const files = await readdir(folder, {withFileTypes:true});
      if (files.some(f => !f.isFile() || !/^[a-f0-9-]{32,36}\.part$/.test(f.name))) continue;
      for (const file of files) {
        const item = join(folder,file.name), stat = await lstat(item);
        if (stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.mtimeMs < cutoff) await unlink(item);
      }
      await rmdir(folder);
    } catch { /* یک نشست دیگه ممکنه همین لحظه فایل خودش رو بسته باشه. */ }
  }
  return mkdtemp(join(base,'session-'));
}

export class WindowsPathSession {
  constructor(grants, cache) { this.grants = grants; this.cache = cache; this.transfer = null; }
  static async open(entries) {
    const grants = await loadPathGrants(entries);
    return new WindowsPathSession(grants, await transferCache());
  }
  async discard() {
    if (this.transfer) {
      await unlink(this.transfer.file).catch(e => { if (e.code !== 'ENOENT') throw e; });
      this.transfer = null;
    }
  }
  async close() { await this.discard(); await rmdir(this.cache); }
  async expire() { if (this.transfer && this.transfer.until <= Date.now()) await this.discard(); }

  async native(job, scope, staged = null) {
    // خود کپی مهلت داره. اگر برگشت دادن فایل شروع شد، نباید پردازه رو وسط بازیابی قطع کنیم.
    return runWindowsScript(helper, { ...job, ...scope, staged, cache:this.cache }, 0);
  }

  async run(job) {
    try {
      await this.expire();
      if (!Number.isSafeInteger(job.until) || job.until <= Date.now()) throw Error('io');
      if (job.operation === 'folders') return { status:'done', result:{ folders:this.grants.map(g => ({ path:g.folder, writable:g.writable })) } };
      const readOnly = job.operation === 'read' || job.operation === 'count_matches';
      const scope = targetFor(this.grants, job.path, !readOnly);
      if (job.operation === 'read') return await this.native(job, scope);
      if (['edit', 'replace_all', 'count_matches'].includes(job.operation)) {
        const fragments = readOnly ? [job.before] : [job.before, job.after];
        for (const fragment of fragments) {
          if (typeof fragment !== 'string') throw Error('match');
          const bytes = Buffer.from(fragment, 'base64');
          if (bytes.length > chunkSize || bytes.toString('base64') !== fragment) throw Error('match');
        }
        if (!job.before || (!readOnly && job.before === job.after)) throw Error('match');
        if (job.operation === 'replace_all') {
          if (!/^[a-f0-9]{64}$/.test(job.revision ?? '')) throw Error('changed');
          if (!Number.isSafeInteger(job.expectedMatches) || job.expectedMatches < 1) throw Error('count');
        }
        return await this.native(job, scope);
      }
      if (!['create','replace','cancel'].includes(job.operation)) throw Error('permission');
      if (job.operation === 'replace' && !/^[a-f0-9]{64}$/.test(job.revision ?? '')) throw Error('changed');
      let t = this.transfer;
      if (job.transferId) {
        if (!t || t.id !== job.transferId || scope.target.toLowerCase() !== t.target.toLowerCase()) throw Error('transfer');
        if (job.operation === 'cancel') {
          await this.discard();
          return { status:'done', result:{cancelled:true, committed:false} };
        }
        if (job.operation !== t.operation || job.revision !== t.revision) throw Error('transfer');
      } else if (t) throw Error('busy');
      if (job.operation === 'cancel' || !Number.isSafeInteger(job.offset) || job.offset < 0 || ![true,false].includes(job.final) ||
          typeof job.data !== 'string') throw Error('transfer');
      const bytes = Buffer.from(job.data, 'base64');
      if (bytes.length > chunkSize || bytes.toString('base64') !== job.data || (!bytes.length && !job.final)) throw Error('transfer');
      if (!t) {
        if (job.offset !== 0) throw Error('transfer');
        const id = randomUUID(), file = join(this.cache, id + '.part');
        await (await open(file, 'wx', 0o600)).close();
        t = this.transfer = { id, file, target:scope.target, operation:job.operation, revision:job.revision, size:0, until:0 };
      }
      t.until = Date.now() + 30 * 60_000;
      const file = await open(t.file, 'r+');
      try {
        // اگه رسید بخش قبلی گم شد، همون بایت‌ها رو بشناس تا دوباره به فایل اضافه نشن.
        if (job.offset === t.size) {
          let written = 0;
          try {
            while (written < bytes.length) {
              const n = await file.write(bytes, written, bytes.length - written, t.size + written);
              if (!n.bytesWritten) throw Error('io');
              written += n.bytesWritten;
            }
            await file.sync();
          } catch (e) { await file.truncate(t.size); throw e; }
          t.size += written;
        } else {
          if (job.offset + bytes.length !== t.size || job.final) throw Error('transfer');
          const prev = Buffer.alloc(bytes.length);
          const read = await file.read(prev, 0, prev.length, job.offset);
          if (read.bytesRead !== bytes.length || !prev.equals(bytes)) throw Error('transfer');
        }
      } finally { await file.close(); }
      if (!job.final) return { status:'done', result:{committed:false, transferId:t.id, nextOffset:t.size} };
      try { return await this.native(job, scope, t.file); }
      finally { await this.discard(); }
    } catch (error) {
      const known = ['permission','ambiguous','missing','exists','changed','match','count','transfer','busy','io'];
      return { status:'failed', code: known.includes(error.message) ? error.message : 'io' };
    }
  }
}
