// Перевод пластинок между Канавкой и Стереоделом: отсканируйте наклейки (или добавьте ящик) — каждая пластинка
// получит новый код в другой серии, остаток переедет, новые этикетки встанут в очередь печати.
import { $, $$, beep, html, lstore, plural, setHtml, toast } from '../lib/dom.js';
import { api, newOpId } from '../lib/api.js';
import * as cat from '../lib/catalog.js';
import { confirmDialog } from '../lib/dialog.js';
import { codeInput } from '../lib/scanner.js';
import { findByBarcode } from '../../shared/catalog.js';
import { looksLikeBarcode, normCode, ownerOf } from '../../shared/codes.js';
import { OWN, addToLabels, allBoxes, boxName, cover, isOwnerRole, setTitle, view } from '../state.js';
import { act } from './record.js';

const KEY = 'transfer-list';
const other = (id: string) => (ownerOf(id) === 'KN' ? 'SD' : 'KN');

export async function viewTransfer() {
  setTitle('Перевод', 'more');
  if (!isOwnerRole()) { setHtml(view(), html`<div class="empty-state"><h2>Только для владельца</h2><p>Переводить пластинки между Канавкой и Стереоделом может владелец.</p></div>`); return; }
  const bx = allBoxes().filter(b => b.titles);
  setHtml(view(), html`<div class="stack">
    <h1>Канавка ↔ Стереодело</h1>
    <p class="muted">Отсканируйте наклейки пластинок, которые переходят к другому владельцу. Каждая получит новый код в другой серии (KN → SD или SD → KN), остаток переедет записью «Перевод» в журнале, продажи до перевода останутся за прежним владельцем. Новые этикетки встанут в очередь печати — старые наклейки замените.</p>
    ${codeInput(code => add(code), 'Наклейка KN/SD или штрихкод', 'Добавить')}
    <select class="input" id="tr-box" aria-label="Добавить весь ящик"><option value="">Добавить все из ящика…</option>
      ${bx.map(b => html`<option value="${b.box}">${boxName(b.box)}, ${b.titles} поз.</option>`)}</select>
    <div id="tr-list"></div>
    <div id="tr-done"></div>
  </div>`);

  const ids = () => lstore.get<string[]>(KEY, []).filter(id => { const r = cat.get(id); return r && !r.archived; });
  function render() {
    const list = ids();
    const n = { KN: list.filter(id => ownerOf(id) === 'KN').length, SD: list.filter(id => ownerOf(id) === 'SD').length };
    setHtml($('#tr-list'), list.length ? html`
      <div class="row"><b class="grow">${list.length} ${plural(list.length, 'пластинка', 'пластинки', 'пластинок')}</b><button class="btn ghost small danger" id="tr-clear">Очистить</button></div>
      <div class="panel flush"><ul class="list">${list.map(id => { const r = cat.get(id)!; return html`<li><div class="item static">${cover(r)}
        <div class="t"><div class="artist">${r.artist}</div><div class="album">${r.album}</div><div class="meta">${id} → ${OWN()[other(id)]}${r.qty ? `, ${r.qty} шт.` : ''}</div></div>
        <button class="x" data-rm="${id}" aria-label="Убрать ${id}">×</button></div></li>`; })}</ul></div>
      <p class="muted small">${[n.KN && `${n.KN} — из Канавки в Стереодело`, n.SD && `${n.SD} — из Стереодела в Канавку`].filter(Boolean).join(', ')}.</p>
      <button class="btn primary big block" id="tr-go">Перевести ${list.length} ${plural(list.length, 'пластинку', 'пластинки', 'пластинок')}</button>` : '');
    $$('[data-rm]').forEach(b => b.addEventListener('click', () => { lstore.set(KEY, ids().filter(x => x !== b.dataset.rm)); render(); }));
    $('#tr-clear')?.addEventListener('click', () => { lstore.set(KEY, []); render(); });
    $('#tr-go')?.addEventListener('click', go);
  }
  function add(raw: string) {
    let r = cat.get(normCode(raw));
    if (r?.archived && r.moved_to) { toast(`${r.id} уже переведена: теперь ${r.moved_to}`, 'error'); beep(false); return; }
    if (!r && looksLikeBarcode(raw)) { const f = findByBarcode(cat.all(), raw); if (f.length === 1) r = f[0]; else if (f.length > 1) { toast('По этому штрихкоду несколько пластинок — отсканируйте наклейку', 'error'); return; } }
    if (!r || r.archived) { beep(false); toast(`Код ${normCode(raw) || raw} не найден`, 'error'); return; }
    const list = ids();
    if (!list.includes(r.id)) list.push(r.id);
    lstore.set(KEY, list); beep(true); render();
  }
  async function go() {
    const list = ids();
    if (!(await confirmDialog(`Перевести ${list.length} ${plural(list.length, 'пластинку', 'пластинки', 'пластинок')}? Они получат новые коды, старые наклейки нужно будет заменить.`, { ok: 'Перевести' }))) return;
    const res = await act(() => api<{ moved: { from: string; to: string; qty: number }[]; records: cat.Rec[] }>('/transfer', { body: { ids: list }, opId: newOpId() }),
      undefined, $('#tr-go') as HTMLButtonElement);
    res.records.forEach(x => cat.put(x));
    addToLabels(res.moved.map(m => m.to));
    lstore.set(KEY, []);
    render();
    setHtml($('#tr-done'), html`<div class="panel stack">
      <b>Готово: ${res.moved.length} ${plural(res.moved.length, 'пластинка переведена', 'пластинки переведены', 'пластинок переведены')}</b>
      <ul class="plain">${res.moved.map(m => html`<li><a href="#/r/${encodeURIComponent(m.from)}">${m.from}</a> → <a href="#/r/${encodeURIComponent(m.to)}"><b>${m.to}</b></a> ${OWN()[ownerOf(m.to)]}${m.qty ? `, ${m.qty} шт.` : ''}</li>`)}</ul>
      <p class="muted small" style="margin:0">Новые этикетки — в очереди печати. Старые наклейки при сканировании ведут на новые карточки.</p>
      <a class="btn primary block" href="#/labels">Печать этикеток</a></div>`);
    toast('Переведено');
  }
  $('#tr-box')!.addEventListener('change', e => {
    const box = (e.target as HTMLSelectElement).value;
    if (!box) return;
    const add = cat.all().filter(r => r.box === box && !r.archived).map(r => r.id);
    lstore.set(KEY, [...new Set([...ids(), ...add])]);
    (e.target as HTMLSelectElement).value = '';
    toast(`Добавлено из ящика «${boxName(box)}»: ${add.length}`);
    render();
  });
  render();
}
