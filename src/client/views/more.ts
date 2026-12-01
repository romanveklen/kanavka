// «Ещё»: сводка, журнал, сотрудники, пароль, импорт.
import { $, $$, dayTitle, el, hhmm, html, money, plural, setHtml, spinner, sstore, toast } from '../lib/dom.js';
import { api, newOpId } from '../lib/api.js';
import * as cat from '../lib/catalog.js';
import { confirmDialog, promptDialog } from '../lib/dialog.js';
import { catalogStats } from '../../shared/catalog.js';
import { KIND_RU, ROLES } from '../../shared/codes.js';

const ROLE_OPTS = { seller: ROLES.seller, cashier: ROLES.cashier, owner: ROLES.owner };
import { S, SRC, isCashier, isOwnerRole, offlineNote, receiptLink, setTitle, srcName, view } from '../state.js';
import { act } from './record.js';

export async function viewMore(logout: () => void) {
  setTitle('Ещё', 'more');
  const c = catalogStats(cat.all());
  const owner = isOwnerRole(), staff = !isCashier();
  let sales: any = null;
  // продавцу сводка продаж не показывается: только каталог
  if (staff) try { sales = (await api<any>('/stats?catalog=0', { retry: false })).sales; } catch { /* без связи — только каталог */ }
  setHtml(view(), html`<div class="stack">
    <div><h1>${S.me!.name}</h1><div class="muted small">${S.me!.role_name}${S.me!.version ? `, версия ${S.me!.version}` : ''}</div></div>
    ${sales || !staff ? '' : offlineNote()}
    ${!staff ? html`<div class="stats"><div><b>${c.in_stock}</b>позиций в наличии</div><div><b>${c.copies}</b>экземпляров</div></div>
      <p class="muted small">Роль «Продавец»: каталог и продажа через сканер. Приход, правки, списания, возвраты и отмены делает сотрудник или владелец.</p>` : html`<div class="stats">
      <div><b>${c.in_stock}</b>позиций в наличии</div>
      <div><b>${c.copies}</b>экземпляров</div>
      <div><b>${sales ? sales.today : '—'}</b>продано сегодня</div>
      <div><b>${sales ? sales.week : '—'}</b>за 7 дней</div>
      <div><b>${money(c.value)}</b>склад по ценам</div>
      <div><b>${sales ? money(sales.month_sum) : '—'}</b>продажи за 30 дней</div>
    </div>`}
    ${!staff ? '' : html`<div class="panel flush"><ul class="menu">
      <li><a href="#/sales"><span>Отчёты: продажи и движение товара</span><span class="muted">›</span></a></li>
      <li><a href="#/journal"><span>Журнал операций</span><span class="muted">›</span></a></li>
      <li><a href="#/labels"><span>Печать этикеток</span><span class="muted">›</span></a></li>
      <li><a href="#/boxes"><span>Ящики</span><span class="muted">›</span></a></li>
      <li><a href="#/stock"><span>Ревизия</span><span class="muted">›</span></a></li>
      ${owner ? html`<li><a href="#/import"><span>Импорт Excel</span><span class="muted">›</span></a></li>` : ''}
      <li><a href="api/export.xlsx" download><span>Экспорт Excel</span><span class="muted">↓</span></a></li>
    </ul></div>`}
    <div class="panel flush"><ul class="menu">
      ${owner ? html`<li><a href="#/users"><span>Сотрудники</span><span class="muted">›</span></a></li>` : ''}
      ${owner ? html`<li><a href="#/shop"><span>Витрина</span><span class="muted">›</span></a></li>` : ''}
      <li><a href="#/certs"><span>Сертификаты</span><span class="muted">›</span></a></li>
      <li><a href="#/notify"><span>Уведомления</span><span class="muted">›</span></a></li>
      <li><a href="#/password"><span>Сменить пароль</span><span class="muted">›</span></a></li>
      <li><button id="logout"><span class="bad">Выйти</span></button></li>
    </ul></div>
    <p class="muted small">Каталог на телефоне: ${cat.size()} ${plural(cat.size(), 'карточка', 'карточки', 'карточек')}${cat.lastSync() ? `, обновлён ${new Date(cat.lastSync()).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}` : ''}.</p>
  </div>`);
  $('#logout')!.addEventListener('click', async () => { await api('/logout', { method: 'POST', body: {} }).catch(() => undefined); logout(); });
}

export async function viewJournal() {
  setTitle('Журнал', 'more');
  const kind = sstore.get('j-kind', 'sale');
  const jsrc = kind === 'sale' ? sstore.get('j-src', '') : '';
  const list = (await api<any[]>('/movements?' + new URLSearchParams({ kind, days: '30' }))).filter(m => !jsrc || m.source === jsrc);
  const byDay = new Map<string, any[]>();
  for (const m of list) {
    const d = dayTitle(m.created_at);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d)!.push(m);
  }
  setHtml(view(), html`<div class="stack">
    <h1>Журнал за 30 дней</h1>
    <div class="chips" id="jk">${[['sale', 'Продажи'], ['return', 'Возвраты'], ['receipt', 'Приход'], ['writeoff', 'Списание'], ['adjust', 'Корректировки'], ['stocktake', 'Ревизии'], ['transfer', 'Переводы'], ['', 'Все операции']].map(([v, l]) => html`<button class="chip" data-v="${v}" aria-pressed="${kind === v}">${l}</button>`)}</div>
    ${kind === 'sale' ? html`<div class="chips" id="js"><button class="chip" data-v="" aria-pressed="${!jsrc}">Везде</button>${Object.entries(SRC()).map(([k, v]) => html`<button class="chip" data-v="${k}" aria-pressed="${jsrc === k}">${v}</button>`)}</div>
      <a class="btn block" href="#/sales">Отчёт по продажам и выгрузка в Excel</a>` : ''}
    ${list.length ? [...byDay].map(([day, ms]) => html`<div>
      <div class="row" style="margin-bottom:6px"><h2 class="grow">${day}</h2>${kind === 'sale' ? html`<span class="muted">${ms.reduce((a, m) => a - m.delta, 0)} шт., ${money(ms.reduce((a, m) => a + -m.delta * (m.price || 0), 0))}</span>` : ''}</div>
      <div class="panel"><ul class="hist">${ms.map(m => html`<li class="${m.cancelled ? 'cancelled' : ''}">
        <span class="delta ${m.delta < 0 ? 'minus' : 'plus'}">${m.delta > 0 ? '+' : ''}${m.delta}</span>
        <a class="grow" href="#/r/${encodeURIComponent(m.record_id)}" style="text-decoration:none"><b>${m.artist || m.record_id}</b>, ${m.album || ''}<br><span class="muted small">${m.kind_name || KIND_RU[m.kind as keyof typeof KIND_RU]}${m.kind === 'sale' || m.kind === 'return' ? ', ' + srcName(m.source) + (m.price != null ? ', ' + money(m.price) : '') : ''}${m.cancelled ? ', отменена' : ''}${m.note ? ', ' + m.note : ''}</span></a>
        <span class="muted small" style="text-align:right">${hhmm(m.created_at)}<br>${m.user_name || ''} ${receiptLink(m.rkey)}</span>
      </li>`)}</ul></div></div>`) : html`<div class="empty-state"><h2>Пусто</h2><p>За последние 30 дней таких операций не было.</p></div>`}
  </div>`);
  $$('#jk [data-v]').forEach(b => b.addEventListener('click', () => { sstore.set('j-kind', b.dataset.v); viewJournal(); }));
  $$('#js [data-v]').forEach(b => b.addEventListener('click', () => { sstore.set('j-src', b.dataset.v); viewJournal(); }));
}

export async function viewUsers() {
  setTitle('Сотрудники', 'more');
  if (!isOwnerRole()) { setHtml(view(), html`<div class="empty-state"><h2>Только для владельца</h2><p>Сотрудников добавляет и отключает владелец.</p></div>`); return; }
  const users = await api<any[]>('/users');
  setHtml(view(), html`<div class="stack">
    <h1>Сотрудники</h1>
    <div class="panel"><ul class="hist">${users.map(u => html`<li><span class="grow"><b class="${u.disabled ? 'muted' : ''}">${u.name}</b><br><span class="muted small">${u.login}, ${u.role_name.toLowerCase()}${u.me ? ', это вы' : ''}${u.disabled ? ', отключён' : ''}</span></span>
      ${u.me ? '' : html`<span class="stack" style="--gap:6px"><button class="btn ghost small" data-pw="${u.login}">Новый пароль</button>
      <select class="input small" data-role="${u.login}" aria-label="Роль ${u.name}">${Object.entries(ROLE_OPTS).map(([k, v]) => html`<option value="${k}" ${k === u.role ? 'selected' : ''}>${v}</option>`)}</select>
      <button class="btn ghost small ${u.disabled ? '' : 'danger'}" data-dis="${u.login}" data-on="${u.disabled ? '0' : '1'}">${u.disabled ? 'Включить' : 'Отключить'}</button></span>`}</li>`)}</ul></div>
    <p class="muted small">Отключённый сотрудник не сможет войти, его телефоны сразу выйдут из приложения. История его операций сохраняется.</p>
    <ul class="muted small" style="margin:0;padding-left:18px">
      <li><b>Владелец</b> — всё, включая сотрудников, импорт, перевод между сериями и витрину.</li>
      <li><b>Сотрудник</b> — склад: приход, продажа, списание, ревизия, правка карточек, этикетки, отчёты.</li>
      <li><b>Продавец</b> — только каталог и продажа через сканер, в том числе «Мелодия». Без правок, прихода, списаний, возвратов, отмен и отчётов.</li>
    </ul>
    <form class="panel stack" id="nu">
      <h2>Добавить сотрудника</h2>
      <label class="field"><span>Имя</span><input class="input" name="name" required maxlength="60"></label>
      <label class="field"><span>Логин</span><input class="input" name="login" autocapitalize="none" required placeholder="латиницей" pattern="[A-Za-z0-9._\\-]{2,32}"></label>
      <label class="field"><span>Пароль, не меньше 8 символов</span><input class="input" name="password" type="text" required minlength="8"></label>
      <label class="field"><span>Роль</span><select class="input" name="role"><option value="seller">Сотрудник</option><option value="cashier">Продавец</option><option value="owner">Владелец</option></select></label>
      <button class="btn primary big block" id="nu-go">Добавить</button>
    </form>
  </div>`);
  const upd = (login: string, body: Record<string, unknown>, ok: string, btn: HTMLButtonElement) =>
    act(() => api('/users/' + encodeURIComponent(login), { body }), ok, btn).then(() => viewUsers());
  $$('[data-dis]').forEach(b => b.addEventListener('click', async () => {
    const on = b.dataset.on === '1';
    if (on && !(await confirmDialog(`Отключить ${b.dataset.dis}?`, { note: 'Он сразу выйдет из приложения на всех телефонах.', ok: 'Отключить', danger: true }))) return;
    upd(b.dataset.dis!, { disabled: on }, on ? 'Сотрудник отключён' : 'Сотрудник включён', b as HTMLButtonElement);
  }));
  $$<HTMLSelectElement>('select[data-role]').forEach(sel => sel.addEventListener('change', async () => {
    const to = sel.value, login = sel.dataset.role!;
    const was = users.find(u => u.login === login)?.role;
    if (!(await confirmDialog(`${login}: роль «${ROLE_OPTS[to as keyof typeof ROLE_OPTS]}»?`, { note: 'Ему нужно будет войти заново.', ok: 'Да' }))) { sel.value = was; return; }
    upd(login, { role: to }, 'Роль изменена', sel as unknown as HTMLButtonElement);
  }));
  $$('[data-pw]').forEach(b => b.addEventListener('click', async () => {
    const pw = await promptDialog(`Новый пароль для ${b.dataset.pw}, не меньше 8 символов`, { required: true, ok: 'Задать' });
    if (!pw) return;
    if (pw.length < 8) { toast('Пароль — не меньше 8 символов', 'error'); return; }
    act(() => api('/users/' + encodeURIComponent(b.dataset.pw!), { body: { password: pw } }), 'Пароль задан, передайте его сотруднику', b as HTMLButtonElement);
  }));
  const op = newOpId();
  el<HTMLFormElement>('#nu').addEventListener('submit', async e => {
    e.preventDefault();
    await act(() => api('/users', { body: Object.fromEntries(new FormData(e.target as HTMLFormElement)), opId: op }), 'Сотрудник добавлен', $('#nu-go') as HTMLButtonElement);
    viewUsers();
  });
}

export async function viewPassword() {
  setTitle('Пароль', 'more');
  setHtml(view(), html`<form class="stack" id="pw">
    <h1>Сменить пароль</h1>
    <label class="field"><span>Текущий пароль</span><input class="input" type="password" name="current" autocomplete="current-password" required></label>
    <label class="field"><span>Новый пароль, не меньше 8 символов</span><input class="input" type="password" name="next" autocomplete="new-password" minlength="8" required></label>
    <p class="muted small">На остальных телефонах после смены пароля нужно будет войти заново.</p>
    <button class="btn primary big block" id="pw-go">Сохранить пароль</button>
  </form>`);
  el<HTMLFormElement>('#pw').addEventListener('submit', async e => {
    e.preventDefault();
    await act(() => api('/me/password', { body: Object.fromEntries(new FormData(e.target as HTMLFormElement)) }), 'Пароль изменён', $('#pw-go') as HTMLButtonElement);
    location.hash = '#/more';
  });
}

export async function viewImport() {
  setTitle('Импорт', 'more');
  if (!isOwnerRole()) { setHtml(view(), html`<div class="empty-state"><h2>Только для владельца</h2><p>Загрузить таблицу Excel может владелец.</p></div>`); return; }
  setHtml(view(), html`<div class="stack">
    <h1>Импорт из Excel</h1>
    <p class="muted">Загрузите файл с листом «БД» (до 2 МБ). Столбцы находятся по заголовкам: ID, Исполнитель, Альбом, Год, Жанр, Стиль, Страна, Состояние, Кол-во, Цена, Ящик. Сначала программа покажет, что изменится, и только потом запишет.</p>
    <form class="panel stack" id="up">
      <input type="file" name="file" accept=".xlsx,.xlsm" required class="input">
      <button class="btn primary big block" id="up-go">Проверить файл</button>
    </form>
    <div id="pv"></div>
  </div>`);
  el<HTMLFormElement>('#up').addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(e.target as HTMLFormElement);
    setHtml($('#pv'), spinner());
    let p: any;
    try { p = await api('/import/preview', { form: fd, timeoutMs: 120000 }); }
    catch (er) { setHtml($('#pv'), html`<div class="panel warn">${(er as Error).message}</div>`); return; }
    const opId = newOpId();
    setHtml($('#pv'), html`<div class="panel stack">
      <h2>Лист «${p.sheet}»: ${p.total} ${plural(p.total, 'пластинка', 'пластинки', 'пластинок')}</h2>
      <dl class="kv"><dt>Новых</dt><dd>${p.added}</dd><dt>Обновятся</dt><dd>${p.updated}</dd>
        <dt>Пропущено строк</dt><dd>${p.skippedCount}</dd>${p.qtyDefaulted ? html`<dt>Без количества</dt><dd>${p.qtyDefaulted}, считаю по 1</dd>` : ''}</dl>
      ${p.missingColumns.length ? html`<div class="warn">Не нашёл столбцы: ${p.missingColumns.join(', ')}. Эти поля останутся пустыми.</div>` : ''}
      ${p.skipped.length ? html`<details ${p.skippedCount ? 'open' : ''}><summary>Пропущенные строки</summary><table class="table"><tr><th>Строка</th><th>ID</th><th>Причина</th></tr>
        ${p.skipped.map((s: any) => html`<tr><td>${s.row}</td><td>${s.id || ''}</td><td>${s.reason}</td></tr>`)}</table></details>` : ''}
      ${p.warningsCount ? html`<details open><summary>Замечания: ${p.warningsCount}</summary><table class="table"><tr><th>Строка</th><th>ID</th><th>Что не так</th></tr>
        ${p.warnings.map((w: any) => html`<tr><td>${w.row}</td><td>${w.id}</td><td>${w.reason}</td></tr>`)}</table></details>` : ''}
      ${p.qtyDiffCount ? html`<details><summary>Количество отличается у ${p.qtyDiffCount}</summary><table class="table"><tr><th>ID</th><th class="n">В приложении</th><th class="n">В файле</th></tr>
        ${p.qtyDiff.map((q: any) => html`<tr><td>${q.id}</td><td class="n">${q.app}</td><td class="n">${q.file}</td></tr>`)}</table></details>
        <label class="row"><input type="checkbox" id="setqty"> <span>Заменить количество на значения из файла</span></label>` : ''}
      <button class="btn primary big block" id="apply">Записать в базу</button>
    </div>`);
    $('#apply')!.addEventListener('click', async ev => {
      const body = new FormData();
      body.append('file', fd.get('file') as Blob);
      body.append('setQty', ($('#setqty') as HTMLInputElement | null)?.checked ? '1' : '0');
      const r = await act(() => api<any>('/import/apply', { form: body, opId, timeoutMs: 300000 }), undefined, ev.target as HTMLButtonElement).catch(() => null);
      if (r && r.added != null) {
        await cat.sync().catch(() => undefined);
        setHtml($('#pv'), html`<div class="panel stack"><h2>Готово</h2><p>Добавлено ${r.added}, обновлено ${r.updated}${r.qtyChanged ? `, количество изменено у ${r.qtyChanged}` : ''}${r.skipped ? `, пропущено строк ${r.skipped}` : ''}.</p><a class="btn primary" href="#/">Открыть каталог</a></div>`);
      }
    });
  });
}
export { confirmDialog };
