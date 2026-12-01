// Служебные команды на своём компьютере (база SQLite в папке data или YDB по YDB_CONNECTION_STRING):
//   node dist/local/cli.js migrate --from-sqlite ../kanavka/data/kanavka.db --dry-run | --apply [--replace]
//   node dist/local/cli.js migrate --from-ydb --dry-run          (старые таблицы в той же YDB)
//   node dist/local/cli.js check
//   node dist/local/cli.js backup [--out файл.json.gz]
//   node dist/local/cli.js restore файл.json.gz --yes
//   node dist/local/cli.js owner ЛОГИН [ИМЯ]           (пароль — из KANAVKA_PASSWORD или с клавиатуры)
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { makeCtx, makeLog } from '../server/boot.js';
import { setup, runAdmin } from '../server/admin.js';
import { dump, pack, restore, unpack } from '../server/domain/backup.js';
import { iso } from '../server/domain/context.js';

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (n: string) => args.includes(n);
const opt = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };

async function ask(q: string, hidden = false): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => { if (s.includes(q)) process.stdout.write(s); };
  return new Promise(res => rl.question(q, a => { rl.close(); if (hidden) process.stdout.write('\n'); res(a); }));
}

async function main() {
  const log = makeLog(false);
  const ctx = await makeCtx({ env: process.env, log: () => undefined });
  try {
    switch (cmd) {
      case 'setup': console.log(JSON.stringify(await setup(ctx))); break;
      case 'migrate': {
        const mode = flag('--apply') ? 'apply' : 'dry-run';
        let legacy;
        const file = opt('--from-sqlite');
        if (file) {
          if (!fs.existsSync(file)) throw new Error('Нет файла ' + file);
          const { openSqlite } = await import('../server/db/sqlite.js');
          legacy = async () => openSqlite(path.resolve(file));
        } else if (!flag('--from-ydb')) throw new Error('Укажите источник: --from-sqlite путь/к/kanavka.db или --from-ydb');
        const r = await runAdmin(ctx, { action: 'migrate', mode, replace: flag('--replace') }, { legacy }) as { text: string; ok: boolean };
        console.log(r.text);
        if (opt('--report')) fs.writeFileSync(opt('--report')!, JSON.stringify(r, null, 2));
        process.exitCode = r.ok ? 0 : 2;
        break;
      }
      case 'check': {
        const r = await runAdmin(ctx, { action: 'check' }, {}) as { text: string; ok: boolean };
        console.log(r.text);
        process.exitCode = r.ok ? 0 : 2;
        break;
      }
      case 'backup': {
        const d = await dump(ctx.db, Date.now(), ctx.cfg.tz);
        const out = opt('--out') || path.join(process.env.DATA_DIR || 'data', 'backups', `kanavka-${iso(Date.now()).slice(0, 16).replace(/[-:]/g, '').replace('T', '-')}.json.gz`);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, pack(d));
        console.log(`Копия сохранена: ${out} (пластинок ${d.counts.k2_records}, записей журнала ${d.counts.k2_movements})`);
        break;
      }
      case 'restore': {
        const file = args[1];
        if (!file || !fs.existsSync(file)) throw new Error('Укажите файл копии');
        const d = unpack(fs.readFileSync(file));
        if (!flag('--yes')) {
          const a = await ask(`Все текущие данные будут заменены копией от ${d.created_at}. Напишите ДА: `);
          if (a.trim().toUpperCase() !== 'ДА') { console.log('Отменено'); break; }
        }
        await setup(ctx);
        const r = await restore(ctx.db, d, ctx.cfg.tz);
        console.log('Восстановлено:', JSON.stringify(r.counts));
        break;
      }
      case 'owner': {
        const login = args[1];
        if (!login) throw new Error('Укажите логин: owner ЛОГИН [ИМЯ]');
        const password = process.env.KANAVKA_PASSWORD || (await ask('Пароль (не меньше 8 символов): ', true));
        await setup(ctx);
        const r = await runAdmin(ctx, { action: 'owner', login, name: args[2], password }, {}) as { created: boolean; login: string };
        console.log(r.created ? `Создан владелец ${r.login}` : `Владельцу ${r.login} задан новый пароль`);
        break;
      }
      default:
        console.log('Команды: setup | migrate | check | backup | restore | owner (см. начало src/local/cli.ts)');
        process.exitCode = 1;
    }
  } catch (e) {
    log('Ошибка: ' + String((e as Error)?.message || e));
    process.exitCode = 1;
  } finally {
    await ctx.db.close();
  }
}
main();
