// این کد مال گادپوریه — قواعد مشترک مسیر و متن بین پل ویندوز و افزونه.
export const DESKTOP_TEXT_LIMIT = 24 * 1024;
export const WINDOWS_SOURCE_LIMIT = 256 * 1024;
const blockedName = /^(?:\.|node_modules$|__pycache__$|AppData$|Windows$|Program Files(?: \(x86\))?$)|~\d|(?:^|[-_. ])(?:credentials?|secrets?|tokens?|passwords?|private[-_ ]?keys?|(?:student|patient)[-_ ]?(?:records?|data|scores?)|database[-_ ]?dump)(?:$|[-_. ])/i;
const windowsDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const textExtension = /\.(?:txt|md|markdown|log|json|jsonc|yml|yaml|toml|ini|xml|html?|css|js|jsx|ts|tsx|mjs|cjs|py|ps1|sh|sql|csv|tsv)$/i;

export function windowsRoot(value) {
  if (value === undefined) return 'desktop';
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(value)) throw new Error('Choose a registered Windows folder alias');
  return value;
}

export function windowsQuery(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 80 || /[/\\\u0000-\u001f]/u.test(value)) {
    throw new Error('Search by part of a file or folder name');
  }
  return value.trim();
}

export function windowsLineRange(first, count) {
  if (!Number.isSafeInteger(first) || first < 1 || first > WINDOWS_SOURCE_LIMIT ||
      !Number.isSafeInteger(count) || count < 1 || count > 240) throw new Error('Choose a valid line range (up to 240 lines)');
  return { first, count };
}

export function desktopRelative(value, allowRoot = false) {
  // گادپوری: این مسیر از چت می‌آید؛ فقط جزءهای نسبی و شناخته‌شده را قبول کن.
  if (allowRoot && (value === undefined || value === '')) return '';
  if (typeof value !== 'string' || !value || value.length > 220 || /[<>:"|?*\u0000-\u001f]/u.test(value)) {
    throw new Error('Invalid project-relative path');
  }
  const parts = value.replace(/\\/g, '/').split('/');
  if (parts.some(part => !part || part === '..' || /[. ]$/.test(part) || blockedName.test(part) || windowsDevice.test(part))) {
    throw new Error('That path is outside the allowed project scope');
  }
  return parts.join('/');
}

export function desktopTextName(path) {
  if (!textExtension.test(path)) throw new Error('This version reads and edits supported text files only');
}

export function checkDesktopText(text) {
  const obviousCredentials = /-----BEGIN [^-]*PRIVATE KEY-----|\b(?:sk-(?:proj-)?[a-z0-9_-]{20,}|gh[pousr]_[a-z0-9]{30,}|github_pat_[a-z0-9_]{25,}|AKIA[A-Z0-9]{16})\b|(?:api[_-]?key|client[_-]?secret|password|access[_-]?token|private[_-]?key)\s*["']?\s*[:=]\s*["']?[^\s"',]{10,}/i;
  if (text.includes('\u0000') || obviousCredentials.test(text)) throw new Error('File has binary or sensitive material and was not sent');
}

export function desktopReplacement(original, before, after) {
  // اگر دو جای فایل شبیه هم باشند، از حدس زدن محل تغییر صرف‌نظر می‌کنیم.
  const encoder = new TextEncoder();
  if (typeof before !== 'string' || typeof after !== 'string' || !before || before === after ||
      encoder.encode(before).length > 300 || encoder.encode(after).length > 300) {
    throw new Error('Choose one short, literal text replacement');
  }
  const start = original.indexOf(before);
  if (start < 0 || original.indexOf(before, start + 1) >= 0) throw new Error('The original text must occur exactly once');
  const updated = original.slice(0, start) + after + original.slice(start + before.length);
  if (encoder.encode(updated).length > DESKTOP_TEXT_LIMIT) throw new Error('The updated file is too large for this version');
  checkDesktopText(updated);
  return updated;
}

export async function desktopHash(data) {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
}
