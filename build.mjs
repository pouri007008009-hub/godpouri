import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';

const rules = await readFile('desktop-rules.mjs', 'utf8');
// موقع بارگذاری، worker فهرست ابزارها رو می‌سازه. پس تعریف ابزارهای هر دو دستگاه باید قبلش بیاد.
const workerFiles = ['desktop-worker.js', 'android-worker.js', 'path-tools.js', 'device-actions.js', 'worker.js'];
const workers = await Promise.all(workerFiles.map(file => readFile(file, 'utf8')));
const serverSource = [rules.replace(/^export /gm, ''), ...workers].join('\n');

await mkdir('dist/server', { recursive: true });
await mkdir('dist/.openai', { recursive: true });
await writeFile('dist/server/index.js', serverSource);
await copyFile('.openai/hosting.json', 'dist/.openai/hosting.json');
