// Сборка: облачная функция (один файл index.js + папка public), сервер для своего компьютера, приложение для телефона.
//   node build.mjs            — всё
//   node build.mjs --no-min   — без сжатия кода приложения (для отладки)
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.dirname(new URL(import.meta.url).pathname);
const out = path.join(root, 'dist');
const fn = path.join(out, 'function');
const pub = path.join(fn, 'public');
const minify = !process.argv.includes('--no-min');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = process.env.APP_VERSION || pkg.version;
const hash = buf => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 10);

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(pub, 'assets'), { recursive: true });

// ---------- приложение для телефона ----------
const zxSrc = fs.readFileSync(require.resolve('@zxing/library/umd/index.min.js'));
const zxName = `assets/zxing-${hash(zxSrc)}.js`;
fs.writeFileSync(path.join(pub, zxName), zxSrc);

const client = await build({
  entryPoints: { app: 'src/client/main.ts', style: 'src/client/app.css' },
  bundle: true, format: 'esm', platform: 'browser', target: ['es2020', 'safari14'], minify, sourcemap: false,
  outdir: pub, entryNames: 'assets/[name]-[hash]', assetNames: 'assets/fonts/[name]-[hash]',
  loader: { '.woff2': 'file' }, metafile: true, logLevel: 'warning',
  define: { __ZXING_URL__: JSON.stringify(zxName) }, legalComments: 'none',
});
const outputs = Object.keys(client.metafile.outputs).map(p => path.relative(pub, path.resolve(root, p)));
const appJs = outputs.find(p => /^assets\/app-.*\.js$/.test(p));
const appCss = outputs.find(p => /^assets\/style-.*\.css$/.test(p));
if (!appJs || !appCss) throw new Error('Не нашёл собранные app.js/style.css: ' + outputs.join(', '));
for (const f of fs.readdirSync('src/client/static')) {
  const src = path.join('src/client/static', f);
  if (f === 'index.html') continue;
  fs.copyFileSync(src, path.join(pub, f));
}
const html = fs.readFileSync('src/client/static/index.html', 'utf8').replace('{{APP_JS}}', appJs).replace('{{APP_CSS}}', appCss);
fs.writeFileSync(path.join(pub, 'index.html'), html);

// список файлов для офлайн-оболочки
const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
// адреса относительные (от sw.js): приложение работает и в корне шлюза, и в kanavka.store/sklad/
const precache = ['./', ...walk(pub).map(f => path.relative(pub, f).split(path.sep).join('/')).filter(u => u !== 'index.html' && !u.endsWith('.map'))].sort();
const swVersion = hash(precache.join('\n') + html);
await build({
  entryPoints: ['src/client/sw.ts'], bundle: true, format: 'iife', platform: 'browser', target: ['es2020'], minify,
  outfile: path.join(pub, 'sw.js'), logLevel: 'warning',
  define: { __PRECACHE__: JSON.stringify(precache), __VERSION__: JSON.stringify(`${version}-${swVersion}`) },
});

// ---------- витрина для покупателей (отдельный адрес, та же функция) ----------
const shopDir = path.join(fn, 'shop');
fs.mkdirSync(path.join(shopDir, 'assets'), { recursive: true });
const shop = await build({
  entryPoints: { shop: 'src/shop/main.ts', 'shop-style': 'src/shop/shop.css' },
  bundle: true, format: 'esm', platform: 'browser', target: ['es2020', 'safari14'], minify, sourcemap: false,
  outdir: shopDir, entryNames: 'assets/[name]-[hash]', assetNames: 'assets/fonts/[name]-[hash]',
  loader: { '.woff2': 'file' }, metafile: true, logLevel: 'warning', legalComments: 'none',
});
const shopOut = Object.keys(shop.metafile.outputs).map(p => path.relative(shopDir, path.resolve(root, p)));
const shopJs = shopOut.find(p => /^assets\/shop-[^/]*\.js$/.test(p));
const shopCss = shopOut.find(p => /^assets\/shop-style-.*\.css$/.test(p));
if (!shopJs || !shopCss) throw new Error('Не нашёл собранную витрину: ' + shopOut.join(', '));
fs.copyFileSync('src/shop/icon.svg', path.join(shopDir, 'icon.svg'));
fs.writeFileSync(path.join(shopDir, 'index.html'), fs.readFileSync('src/shop/index.html', 'utf8').replace('{{SHOP_JS}}', '/' + shopJs).replace('{{SHOP_CSS}}', '/' + shopCss));

// ---------- облачная функция: один файл со всеми зависимостями ----------
await build({
  entryPoints: ['src/server/function.ts'], bundle: true, platform: 'node', target: 'node22', format: 'cjs',
  outfile: path.join(fn, 'index.js'), minify: false, keepNames: true, sourcemap: false, logLevel: 'warning', legalComments: 'none',
  define: { 'process.env.APP_VERSION': JSON.stringify(version) },
  external: ['node:sqlite'],
});

// для запуска собранной функции на своём компьютере (в корне проекта "type": "module");
// в архив для облака этот файл не кладётся (см. kanavka.sh)
fs.writeFileSync(path.join(fn, 'package.json'), JSON.stringify({ type: 'commonjs', private: true }) + '\n');

// ---------- сервер и консольные команды для своего компьютера ----------
await build({
  entryPoints: { server: 'src/local/server.ts', cli: 'src/local/cli.ts' }, bundle: true, platform: 'node', target: 'node22',
  format: 'esm', outdir: path.join(out, 'local'), packages: 'external', logLevel: 'warning',
  define: { 'process.env.APP_VERSION': JSON.stringify(version) },
});

const size = p => fs.statSync(p).size;
const total = walk(fn).reduce((a, f) => a + size(f), 0);
console.log(`Собрано: версия ${version}. Витрина ${(size(path.join(shopDir, shopJs)) / 1024).toFixed(0)} КБ. Функция ${(size(path.join(fn, 'index.js')) / 1024).toFixed(0)} КБ, приложение ${(size(path.join(pub, appJs)) / 1024).toFixed(0)} КБ, всего ${(total / 1024 / 1024).toFixed(2)} МБ, файлов в офлайн-кэше ${precache.length}`);
