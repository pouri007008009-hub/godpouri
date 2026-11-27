// این کد مال گادپوریه — دسترسی واقعی ویندوز از همین پل محلی می‌گذرد.
import { execFile } from 'node:child_process';
import { lstat, realpath, opendir, open, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { DESKTOP_TEXT_LIMIT, WINDOWS_SOURCE_LIMIT, desktopRelative, desktopTextName, checkDesktopText, desktopReplacement,
  desktopHash, windowsRoot, windowsQuery, windowsLineRange } from './desktop-rules.mjs';

const runFile = promisify(execFile);
const textDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

async function openRoot(alias, folder, writable) {
  const info = await lstat(folder);
  if (!info.isDirectory() || info.isSymbolicLink() || normalize(await realpath(folder)) !== normalize(folder)) {
    throw new Error('The registered folder must be a real local directory');
  }
  const identity = await lstat(folder, { bigint: true });
  const stamp = await desktopHash([alias, normalize(folder), identity.dev, identity.ino].join('\n'));
  return { folder, identity, stamp, writable };
}

export async function loadWindowsRoots(desktop, localConfig) {
  const roots = new Map();
  if (desktop) roots.set('desktop', await openRoot('desktop', desktop, true));
  let bytes;
  try {
    const info = await lstat(localConfig);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 8192) throw new Error('Invalid local folder configuration');
    bytes = await readFile(localConfig, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return roots;
    throw error;
  }
  const configured = JSON.parse(bytes);
  if (!Array.isArray(configured) || configured.length > 12) throw new Error('Register at most 12 project folders locally');
  for (const entry of configured) {
    const alias = windowsRoot(entry?.alias);
    const rawFolder = entry?.path;
    if (alias === 'desktop' || roots.has(alias) || typeof rawFolder !== 'string' || !isAbsolute(rawFolder) ||
        (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(rawFolder)) ||
        typeof entry.writable !== 'boolean') throw new Error('Invalid registered project folder');
    const folder = resolve(rawFolder);
    const home = normalize(homedir());
    const protectedHomePaths = [home, join(home, 'Documents'), join(home, 'Downloads'), join(home, 'AppData')].map(normalize);
    const insideHome = relative(home, normalize(folder)).split(sep);
    if (folder === resolve(folder, '..') || protectedHomePaths.includes(normalize(folder)) ||
        (normalize(folder).startsWith(home + sep) && ['appdata', '.ssh', '.codex', '.aws', '.azure'].includes(insideHome[0])) ||
        folder.slice(process.platform === 'win32' ? 3 : 1).split(sep).some(part => {
          try { desktopRelative(part); return false; } catch { return true; }
        })) throw new Error('Choose a specific project folder');
    roots.set(alias, await openRoot(alias, folder, entry.writable));
  }
  return roots;
}

export async function discoverWindowsDesktop() {
  if (process.platform !== 'win32') throw new Error('This device bridge currently supports Windows');
  const command = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); [Console]::Write([Environment]::GetFolderPath('DesktopDirectory'))";
  const { stdout } = await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true, timeout: 8000, encoding: 'utf8', maxBuffer: 4096
  });
  const folder = stdout.trim();
  if (!isAbsolute(folder)) throw new Error('Windows did not return a Desktop folder');
  return realpath(folder);
}

async function resolveDesktop(profile, name, directory = false) {
  const root = profile.folder;
  // قبل از خواندن یا نوشتن، مطمئن شو پوشه به مقصد دیگری عوض نشده است.
  const rootInfo = await lstat(root, { bigint: true });
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() ||
      rootInfo.dev !== profile.identity.dev || rootInfo.ino !== profile.identity.ino ||
      normalize(await realpath(root)) !== normalize(root)) throw new Error('The registered project folder changed');
  const subpath = desktopRelative(name, directory);
  const parts = subpath ? subpath.split('/') : [];
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    if ((await lstat(path)).isSymbolicLink()) throw new Error('Links and junctions are not followed');
    const actual = await realpath(path);
    if (normalize(actual) !== normalize(path)) throw new Error('Links and junctions are not followed');
  }
  const rel = relative(root, path);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error('The file is outside its registered folder');
  const info = await lstat(path);
  if (directory ? !info.isDirectory() : (!info.isFile() || info.nlink !== 1)) {
    throw new Error(directory ? 'Project folder not found' : 'File is not a regular unlinked file');
  }
  return { path, info, subpath };
}

async function readText(root, name, { range, forEdit = false } = {}) {
  desktopTextName(name);
  const { path, info, subpath } = await resolveDesktop(root, name);
  if (info.size > (range ? WINDOWS_SOURCE_LIMIT : DESKTOP_TEXT_LIMIT)) {
    throw new Error(forEdit ? 'Text replacement is limited to files up to 24 KiB'
      : range ? 'Line-range reading is limited to files up to 256 KiB' : 'For files above 24 KiB, request a line range');
  }
  const handle = await open(path, 'r');
  try {
    const opened = await handle.stat();
    if (opened.nlink !== 1 || !sameFile(info, opened)) throw new Error('The file changed while it was being opened');
    const buffer = Buffer.alloc(Number(info.size));
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const chunk = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (!chunk.bytesRead) break;
      bytesRead += chunk.bytesRead;
    }
    const checked = await resolveDesktop(root, subpath);
    if (!sameFile(info, checked.info) || bytesRead !== info.size) throw new Error('The file changed while it was being read');
    const bytes = buffer.subarray(0, bytesRead);
    // گادپوری: نتیجهٔ خواندن برش‌خورده هم از بررسی کل متن عبور می‌کند.
    const text = textDecoder.decode(bytes);
    checkDesktopText(text);
    if (range) {
      const lines = text.match(/[^\r\n]*(?:\r\n|\n|\r)|[^\r\n]+$/g) ?? [];
      if (range.first > Math.max(lines.length, 1)) throw new Error('The starting line is beyond the end of the file');
      const selected = [];
      let size = 0;
      for (const line of lines.slice(range.first - 1, range.first - 1 + range.count)) {
        size += Buffer.byteLength(line);
        if (size > DESKTOP_TEXT_LIMIT) break;
        selected.push(line);
      }
      if (lines.length && !selected.length) throw new Error('The requested line exceeds 24 KiB');
      return { path: subpath, text: selected.join(''), totalLines: lines.length, first: range.first, lineCount: selected.length };
    }
    return { path, subpath, text, hash: await desktopHash(bytes) };
  } finally {
    await handle.close();
  }
}

async function listFolder(root, name) {
  const { path, subpath } = await resolveDesktop(root, name, true);
  const current = await opendir(path);
  const entries = [];
  let inspected = 0;
  let truncated = false;
  for await (const item of current) {
    if (++inspected > 400 || entries.length >= 80) { truncated = true; break; }
    try { desktopRelative(item.name); } catch { continue; }
    if (item.isSymbolicLink() || (!item.isFile() && !item.isDirectory())) continue;
    entries.push({ name: item.name, kind: item.isDirectory() ? 'folder' : 'file' });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return { folder: subpath, entries, truncated };
}

async function findNames(root, from, query) {
  const matches = [];
  const folders = [{ name: from, depth: 0 }];
  const needle = query.toLowerCase();
  let inspected = 0;
  let truncated = false;
  // سقف بازدید برای این است که جست‌وجوی یک نام، پل را معطل نکند.
  for (const { name, depth } of folders) {
    const { path } = await resolveDesktop(root, name, true);
    for await (const item of await opendir(path)) {
      if (++inspected > 1600 || matches.length >= 50) return { folder: from, matches, truncated: true };
      const child = name ? name + '/' + item.name : item.name;
      try { desktopRelative(child); } catch { continue; }
      if (item.isSymbolicLink() || (!item.isFile() && !item.isDirectory())) continue;
      if (item.name.toLowerCase().includes(needle)) matches.push({ path: child, kind: item.isDirectory() ? 'folder' : 'file' });
      if (!item.isDirectory()) continue;
      if (depth >= 5 || folders.length >= 160) { truncated = true; continue; }
      try {
        await resolveDesktop(root, child, true);
        folders.push({ name: child, depth: depth + 1 });
      } catch { /* پوشهٔ جابه‌جا شده یا لینک را رد کن. */ }
    }
  }
  return { folder: from, matches, truncated };
}

export async function handleLocalDesktopJob(roots, job) {
  if (job.kind === 'roots') {
    return { folders: [...roots].map(([root, profile]) => ({ root, writable: profile.writable })) };
  }
  const alias = windowsRoot(job.root);
  const root = roots.get(alias);
  if (!root) throw new Error('This project folder has not been granted locally');
  if (job.kind === 'list') return { root: alias, ...await listFolder(root, job.path) };
  if (job.kind === 'find') {
    return { root: alias, ...await findNames(root, desktopRelative(job.path, true), windowsQuery(job.query)) };
  }
  if (job.kind === 'read') {
    if (job.forEdit && !root.writable) throw new Error('This project folder is read-only');
    const range = job.range === undefined ? undefined : windowsLineRange(job.range.first, job.range.count);
    const file = await readText(root, job.path, { range, forEdit: job.forEdit });
    if (range) return { root: alias, ...file };
    return { root: alias, path: file.subpath, text: file.text, hash: file.hash, ...(job.forEdit ? { rootStamp: root.stamp } : {}) };
  }
  if (job.kind !== 'replace' || !/^[a-f0-9]{64}$/.test(job.baseHash ?? '') || !/^[a-f0-9]{64}$/.test(job.nextHash ?? '')) {
    throw new Error('Invalid Windows folder job');
  }
  // اثر تأیید به همان پوشه و همان نسخهٔ فایل محدود است.
  if (!root.writable || (job.root !== undefined && job.rootStamp !== root.stamp)) {
    throw new Error('The registered folder or its write permission changed after the preview');
  }
  const file = await readText(root, job.path, { forEdit: true });
  if (file.hash !== job.baseHash) throw new Error('The file changed after the preview');
  const replacement = desktopReplacement(file.text, job.before, job.after);
  if (await desktopHash(replacement) !== job.nextHash) throw new Error('The proposed write does not match the approval');
  const parent = resolve(file.path, '..');
  const scratch = join(parent, '.godpouri-' + randomUUID());
  try {
    await writeFile(scratch, replacement, { flag: 'wx', mode: 0o600 });
    if ((await readText(root, job.path)).hash !== job.baseHash) throw new Error('The file changed before writing');
    await rename(scratch, file.path);
  } finally {
    await rm(scratch, { force: true });
  }
  const verified = await readText(root, job.path);
  if (verified.hash !== job.nextHash) throw new Error('The final file failed readback verification');
  return { root: alias, path: verified.subpath, hash: verified.hash };
}
