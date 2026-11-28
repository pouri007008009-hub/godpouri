import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { delimiter, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export function systemPowerShell() {
  if (process.platform !== 'win32' || !process.env.SystemRoot) throw new Error('Windows PowerShell is unavailable');
  const programFiles = process.env.ProgramFiles;
  if (programFiles) {
    const trusted = realpathSync.native(programFiles).toLowerCase() + sep;
    const dirs = [join(programFiles, 'PowerShell', '7'), ...(process.env.PATH ?? '').split(delimiter)];
    for (const directory of dirs) {
      if (!isAbsolute(directory)) continue;
      const candidate = join(directory, 'pwsh.exe');
      if (!existsSync(candidate)) continue;
      const exe = realpathSync.native(candidate);
      // توی PATH ممکنه یک پوشهٔ پروژه هم باشه. مسیر واقعی PowerShell باید زیر Program Files قرار بگیره.
      if (exe.toLowerCase().startsWith(trusted)) return exe;
    }
  }
  return join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function runWindowsScript(script, input, timeout, signal) {
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-File', fileURLToPath(script)];
  return new Promise((resolve, reject) => {
    const child = execFile(systemPowerShell(), args, { windowsHide: true, timeout, signal, maxBuffer: 300_000, encoding: 'utf8' },
      (error, stdout) => {
        if (error) return reject(new Error('The local Windows action did not finish'));
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error('The Windows helper returned an unreadable result'));
        }
      });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input), 'utf8');
  });
}
