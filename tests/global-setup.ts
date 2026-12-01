// Перед тестами собираем приложение: e2e и проверки «двух копий сервера» запускают dist/local/server.js.
import { execFileSync } from 'node:child_process';
import path from 'node:path';

export default function setup() {
  if (process.env.SKIP_BUILD === '1') return;
  const root = path.resolve(__dirname, '..');
  execFileSync(process.execPath, [path.join(root, 'build.mjs')], { cwd: root, stdio: 'inherit' });
}
