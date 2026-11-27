// این کد مال گادپوریه — ساخت نسخهٔ آمادهٔ نصب از سورس افزونه.
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';

await mkdir('dist/server', { recursive: true });
await mkdir('dist/.openai', { recursive: true });
const [rules, ...parts] = await Promise.all(['desktop-rules.mjs', 'desktop-worker.js', 'android-worker.js', 'worker.js'].map(path => readFile(path, 'utf8')));
await writeFile('dist/server/index.js', [rules.replace(/^export /gm, ''), ...parts].join('\n'));
await copyFile('.openai/hosting.json', 'dist/.openai/hosting.json');
