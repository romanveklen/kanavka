// Ревизия: список, сканирование с нескольких телефонов, сверка и применение (применяет владелец).
import { $, $$, beep, html, lstore, plural, setHtml, sstore, toast, when } from '../lib/dom.js';
import { api, newOpId } from '../lib/api.js';
import * as cat from '../lib/catalog.js';
import { confirmDialog, promptDialog } from '../lib/dialog.js';
import { codeInput, startScanner } from '../lib/scanner.js';
import { S, allBoxes, boxName, cover, isOwnerRole, setTitle, view } from '../state.js';
import { act } from './record.js';

const STATUS: Record<string, string> = { open: 'идёт', applied: 'применена', cancelled: 'отменена' };

export async function viewStocktakes() {
  setTitle('Ревизия', 'more');
  const list = await api<any[]>('/stocktakes');
  const bx = allBoxes();
  const lastSt = lstore.get<string>('last-st-box', '');
  const open = list.filter(s => s.status === 'open');
  setHtml(view(), html`<div class="stack">
    <h1>Ревизия</h1>
    <p class="muted">Сканируете всё, что физически лежит в ящиках, и программа показывает, чего не хватает, что лишнее и что лежит не на своём месте. Сканировать можно вдвоём-втроём с разных телефонов в одну ревизию.</p>
    ${open.length ? html`<div class="panel flush"><ul class="menu">${open.map(s => html`<li><a href="#/stock/${s.id}"><span><b>${s.name}</b><br><span class="muted small">${s.scans} ${plural(s.scans, 'скан', 'скана', 'сканов')}, начал ${s.started_by_name || '—'}</span></span><span class="btn primary">Продолжить</span></a></li>`)}</ul></div>` : ''}
    <form class="panel stack" id="new-st">
      <h2>Новая ревизия</h2>
      <label class="field"><span>Что проверяем</span><select class="input" name="box">
        <option value="">Весь магазин</option>
        ${bx.map(b => html`<option value="${b.box}" ${b.box === lastSt ? 'selected' : ''}>${boxName(b.box)}, ${b.copies} шт.</option>`)}
      </select></label>
      <button class="btn primary big block" id="st-go">Начать</button>
    </form>
    ${list.filter(s => s.status !== 'open').length ? html`<div><h2 style="margin-bottom:8px">Прошлые</h2><div class="panel flush"><ul class="menu">
      ${list.filter(s => s.status !== 'open').map(s => html`<li><a href="#/stock/${s.id}/report"><span>${s.name}<br><span class="muted small">${STATUS[s.status]}, ${s.scans} ${plural(s.scans, 'скан', 'скана', 'сканов')}</span></span><span class="muted">›</span></a></li>`)}
    </ul></div></div>` : ''}
  </div>`);
  const opId = newOpId();
  $('#new-st')!.addEventListener('submit', async e => {
    e.preventDefault();
    const box = String(new FormData(e.target as HTMLFormElement).get('box') || '');
    lstore.set('last-st-box', box);
    const s = await act(() => api('/stocktakes', { body: { box }, opId }), undefined, $('#st-go') as HTMLButtonElement);
    location.hash = '#/stock/' + s.id;
  });
}

interface Scan { id: string; code: string; box: string | null; user: string; created_at: string }

export async function viewStocktake(id: string) {
  let s = await api<any>('/stocktakes/' + id);
  if (s.status !== 'open') { location.hash = `#/stock/${id}/report`; return; }
  setTitle(s.name, 'more');
  const bx = s.box ? [] : allBoxes();
  // ящик, который сканируете сейчас, запоминается на телефоне до конца ревизии (и после перезапуска приложения);
  // в новой ревизии по умолчанию не выбран: иначе все сканы «приписались» бы к первому ящику и при применении пластинки переехали бы туда
  let curBox: string = s.box || lstore.get('st-box-' + id, '');
  let recent: Scan[] = s.recent;
  let total: number = s.total;
  // сколько должно быть по базе — считается по копии каталога на телефоне
  const expected = () => cat.all().filter(r => r.qty > 0 && (!s.box || r.box === s.box)).reduce((a, r) => a + r.qty, 0);
  setHtml(view(), html`<div class="stack">
    <div><h1>${s.name}</h1></div>
    <div class="panel stack">
      <div class="row"><div class="big-count" id="st-total">${total}</div><div class="grow muted" id="st-exp">из ${expected()} шт. по базе</div></div>
      <div class="progress"><div id="st-bar" style="width:${Math.min(100, (total / Math.max(1, expected())) * 100)}%"></div></div>
    </div>
    ${s.box ? '' : html`<div><div class="muted small" style="margin-bottom:6px">Сейчас сканирую ящик:</div>
      <div class="chips wrap" id="st-box"><button class="chip" data-v="" aria-pressed="${!curBox}">Не указан</button>${bx.map(b => html`<button class="chip" data-v="${b.box}" aria-pressed="${curBox === b.box}" >${boxName(b.box)}</button>`)}
      <button class="chip" data-v="__other" aria-pressed="false">Другой…</button></div></div>`}
    <div class="scanner" id="cam"></div>
    ${codeInput(code => scan(code))}
    <div id="last"></div>
    <div class="panel"><h2 style="margin-bottom:4px">Последние</h2><ul class="scanlog" id="log"></ul></div>
    <div class="row"><a class="btn primary grow big" href="#/stock/${id}/report">Посмотреть расхождения</a></div>
  </div>`);

  const showTotals = () => {
    if (!$('#st-total')) return;
    $('#st-total')!.textContent = String(total);
    $('#st-exp')!.textContent = `из ${expected()} шт. по базе`;
    ($('#st-bar') as HTMLElement).style.width = Math.min(100, (total / Math.max(1, expected())) * 100) + '%';
  };
  const renderLog = () => {
    const log = $('#log');
    if (!log) return;
    setHtml(log, recent.length ? html`${recent.slice(0, 30).map(sc => {
      const r = cat.get(sc.code);
      return html`<li><span class="code">${sc.code}</span><span class="grow">${r ? `${r.artist}, ${r.album}` : html`<span class="bad">не в базе</span>`}<br><span class="muted small">${sc.box ? 'ящик ' + sc.box + ', ' : ''}${sc.user || ''}</span></span>
      <button class="btn ghost small" data-del="${sc.id}" aria-label="Убрать скан">Убрать</button></li>`;
    })}` : '<li class="muted">Пока ничего не отсканировано.</li>');
    $$('[data-del]', log).forEach(b => b.addEventListener('click', async () => {
      await act(() => api(`/stocktakes/${id}/scans/${b.dataset.del}`, { method: 'DELETE' }), 'Скан убран', b as HTMLButtonElement);
      await refresh(true);
    }));
  };
  // опрос раз в 4 секунды: приходят только новые сканы (свои и с других телефонов)
  const refresh = async (full = false) => {
    try {
      const since = !full && recent.length ? recent[0].id : '';
      const x = await api<any>(`/stocktakes/${id}${since ? '?since=' + encodeURIComponent(since) : ''}`, { retry: false });
      if (x.status !== 'open') { toast('Ревизию закрыли'); location.hash = `#/stock/${id}/report`; return; }
      s = x; total = x.total;
      if (since) { const known = new Set(recent.map(r => r.id)); recent = [...x.recent.filter((r: Scan) => !known.has(r.id)), ...recent].slice(0, 60); }
      else recent = x.recent;
      showTotals(); renderLog();
    } catch { /* нет связи — попробуем в следующий раз */ }
  };
  renderLog();
  $$('#st-box [data-v]').forEach(b => b.addEventListener('click', async () => {
    let v = b.dataset.v || '';
    if (v === '__other') { v = ((await promptDialog('Номер или название места', { required: true, ok: 'Выбрать' })) || '').trim(); if (!v) return; }
    curBox = v; lstore.set('st-box-' + id, v);
    $$('#st-box [data-v]').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
    toast(v ? 'Ящик: ' + v : 'Ящик не указан: место пластинок не проверяется');
  }));

  async function scan(code: string) {
    try {
      const r = await api<any>(`/stocktakes/${id}/scan`, { body: { code, box: curBox } });
      beep(!r.warnings.length);
      if (r.record) cat.put(r.record);
      total = r.total ?? total + 1;
      setHtml($('#last'), html`<div class="panel ${r.warnings.length ? 'warn' : ''}">
        <div class="result">${r.record ? cover(r.record) : ''}<div class="grow">
          <b>${r.record ? r.record.artist : r.code}</b><div>${r.record ? r.record.album : ''}</div>
          <div class="${r.warnings.length ? 'bad' : 'good'} small">${r.warnings.length ? r.warnings.join('. ') : `Есть${r.count > 1 ? `, это ${r.count}-й экземпляр` : ''}`}</div>
        </div></div></div>`);
      showTotals();
      refresh();
    } catch (e) { beep(false); toast((e as Error).message, 'error'); }
  }
  const stop = startScanner($('#cam')!, scan);
  const poll = setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, 4000);
  S.cleanup = () => { stop(); clearInterval(poll); };
}

export async function viewReport(id: string) {
  const rep = await api<any>(`/stocktakes/${id}/report`);
  const s = rep.stocktake;
  setTitle(s.name, 'more');
  const open = s.status === 'open';
  const owner = isOwnerRole();
  // продажи и приходы во время ревизии уже учтены в «найдено»
  const dur = (it: any) => (it.during ? html`<br><span class="muted">${it.scanned} скан., ${it.during > 0 ? '+' : ''}${it.during} за время ревизии</span>` : '');
  const line = (it: any, extra: unknown) => html`<li><a class="item" href="#/r/${encodeURIComponent(it.id)}">${cover(it)}
    <div class="t"><div class="artist">${it.artist}</div><div class="album">${it.album}</div><div class="meta">${it.id}${it.box ? ', по базе ящик ' + it.box : ''}</div></div>
    <div class="small" style="text-align:right">${extra}</div></a></li>`;
  const section = (title: string, items: any[], render: (it: any) => unknown, note = '') => (items.length ? html`<div><h2 style="margin-bottom:4px">${title}, ${items.length}</h2>
    ${note ? html`<p class="muted small" style="margin:0 0 8px">${note}</p>` : ''}<div class="panel flush"><ul class="list">${items.map(render)}</ul></div></div>` : '');
  setHtml(view(), html`<div class="stack">
    <h1>${s.name}</h1>
    ${open ? '' : html`<p class="muted">Ревизия ${s.status === 'applied' ? 'применена' : 'отменена'} ${s.finished_at ? when(s.finished_at) : ''}. Ниже — расхождения на текущий момент.</p>`}
    <div class="stats">
      <div><b class="good">${rep.ok}</b>совпало</div>
      <div><b class="${rep.missing.length ? 'bad' : ''}">${rep.missing.length}</b>не нашлось</div>
      <div><b>${rep.surplus.length}</b>лишних</div>
      <div><b>${rep.moved.length}</b>не в своём ящике</div>
    </div>
    ${section('Не нашлось', rep.missing, it => line(it, html`<span class="bad">${it.counted} из ${it.expected}</span>${dur(it)}`), 'При применении остаток станет равен найденному количеству.')}
    ${section('Лишние', rep.surplus, it => line(it, html`<span class="good">${it.counted}, в базе ${it.expected}</span>${dur(it)}`))}
    ${section('Не в своём ящике', rep.moved, it => line(it, html`найдена в ${it.foundBox}`))}
    ${section('Часть экземпляров здесь', rep.partial || [], it => line(it, html`${it.counted} из ${it.expected}`), 'По базе эти пластинки лежат в другом ящике. Остаток не меняется: остальные экземпляры могут быть там.')}
    ${rep.unknown.length ? html`<div><h2 style="margin-bottom:4px">Коды не из базы, ${rep.unknown.length}</h2>
      <div class="panel"><ul class="scanlog">${rep.unknown.map((u: any) => html`<li><span class="code grow">${u.code}</span><span class="muted">${u.count} шт.</span><a class="btn ghost small" href="#/new" data-new="${u.code}">Добавить</a></li>`)}</ul></div></div>` : ''}
    ${open ? html`<div class="panel stack">
      ${owner ? html`<label class="row"><input type="checkbox" id="upd-box" checked> <span>Записать новое место для пластинок не в своём ящике</span></label>
      <button class="btn primary big block" id="apply">Применить: остатки станут как при ревизии</button>`
      : html`<p class="muted small" style="margin:0">Применить или отменить ревизию может владелец.</p>`}
      <div class="row"><a class="btn grow" href="#/stock/${id}">Продолжить сканирование</a>${owner ? html`<button class="btn danger" id="cancel">Отменить ревизию</button>` : ''}</div>
    </div>` : ''}
  </div>`);
  // код из ревизии подставится в форму новой пластинки
  $$('[data-new]').forEach(a => a.addEventListener('click', () => sstore.set('new-id', a.dataset.new)));
  if (open && owner) {
    const applyOp = newOpId(), cancelOp = newOpId();
    $('#apply')!.addEventListener('click', async e => {
      const n = rep.missing.length;
      if (!(await confirmDialog('Применить ревизию?', { note: n ? `${n} ${plural(n, 'позиция будет отмечена', 'позиции будут отмечены', 'позиций будут отмечены')} как отсутствующие.` : 'Остатки станут как при ревизии.', ok: 'Применить' }))) return;
      const r = await act(() => api(`/stocktakes/${id}/apply`, { body: { updateBoxes: ($('#upd-box') as HTMLInputElement).checked }, opId: applyOp, timeoutMs: 120000 }), undefined, e.target as HTMLButtonElement);
      toast(`Готово: остатки изменены у ${r.changed}, место у ${r.moved}`);
      await cat.sync().catch(() => undefined);
      viewReport(id);
    });
    $('#cancel')!.addEventListener('click', async e => {
      if (!(await confirmDialog('Отменить ревизию?', { note: 'Сканы сохранятся, но остатки не изменятся.', ok: 'Отменить ревизию', cancel: 'Не отменять', danger: true }))) return;
      await act(() => api(`/stocktakes/${id}/cancel`, { body: {}, opId: cancelOp }), 'Ревизия отменена', e.target as HTMLButtonElement);
      location.hash = '#/stock';
    });
  }
}
