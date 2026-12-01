// Этикетки 58×40 мм: список на печать хранится в телефоне.
import { $, $$, beep, html, lstore, plural, setHtml, spinner, toast } from '../lib/dom.js';
import { api } from '../lib/api.js';
import * as cat from '../lib/catalog.js';
import { confirmDialog } from '../lib/dialog.js';
import { drawLabel, printLabelImages, type LabelData, type LabelOpt } from '../lib/labels.js';
import { findByBarcode, searchCatalog } from '../../shared/catalog.js';
import { looksLikeBarcode, normCode } from '../../shared/codes.js';
import { addToLabels, allBoxes, boxName, setTitle, view } from '../state.js';

export async function viewLabels() {
  setTitle('Этикетки', 'more');
  const opt: LabelOpt = { dpi: 203, price: true, perCopy: false, ...lstore.get('label-opt', {}) };
  delete opt.orient;   // выбор страницы убран: всегда 58×40
  const bx = allBoxes().filter(b => b.titles);
  setHtml(view(), html`<div class="stack">
    <h1>Этикетки 58×40 мм</h1>
    <p class="muted">Добавьте пластинки: кодом, USB-сканером, целым ящиком, из карточки пластинки или из накопителя сканера. Готовые этикетки печатаются прямо из браузера или сохраняются картинками для приложения принтера.</p>
    <form class="ac" id="lb-find" autocomplete="off" novalidate>
      <div class="row code-in">
        <input class="input grow" id="lb-q" type="search" enterkeyhint="go" autocapitalize="off" placeholder="Код, штрихкод, исполнитель или альбом"
          role="combobox" aria-label="Найти пластинку" aria-autocomplete="list" aria-controls="lb-ac" aria-expanded="false">
        <button class="btn" type="submit">Добавить</button></div>
      <ul class="ac-list hidden" id="lb-ac" role="listbox" aria-label="Найденные пластинки"></ul>
    </form>
    <select class="input" id="lb-box" aria-label="Добавить весь ящик"><option value="">Добавить все из ящика…</option>
      ${bx.map(b => html`<option value="${b.box}">${boxName(b.box)}, ${b.titles} поз.</option>`)}</select>
    <div class="panel stack">
      <label class="row"><input type="checkbox" id="o-price" ${opt.price ? 'checked' : ''}> <span>Печатать цену</span></label>
      <label class="row"><input type="checkbox" id="o-copy" ${opt.perCopy ? 'checked' : ''}> <span>По этикетке на каждый экземпляр в наличии</span></label>
      <div class="field"><span>Разрешение принтера</span>
        <div class="mode" id="o-dpi" role="group" aria-label="Разрешение принтера">
          <button type="button" data-v="203" aria-pressed="${opt.dpi !== 300}">203 dpi</button>
          <button type="button" data-v="300" aria-pressed="${opt.dpi === 300}">300 dpi</button></div>
        <p class="muted small" style="margin:6px 0 0">203 dpi — почти все недорогие термопринтеры (Xprinter, Niimbot, Phomemo). 300 dpi — Brother QL и похожие.</p></div>
    </div>
    <div class="row"><div class="grow"><b id="lb-count"></b></div><button class="btn ghost small danger" id="lb-clear">Очистить</button></div>
    <div class="labels" id="lb-prev"></div>
    <div class="lb-actions stack" id="lb-act">
      <button class="btn primary big block" id="lb-print">Печать</button>
      <button class="btn block" id="lb-save">Сохранить картинками</button>
      <p class="muted small">Печать: в окне печати выберите термопринтер, размер бумаги 58×40 мм, поля «нет», масштаб 100%. Картинки подходят для приложений Niimbot, Phomemo, Xprinter и других: сохраните и откройте в приложении принтера. Картинку отдельной этикетки можно сохранить долгим нажатием.</p>
    </div>
  </div>`);

  let canvases: { id: string; cv: HTMLCanvasElement; n: number }[] = [];
  const saveOpt = () => lstore.set('label-opt', opt);
  async function render() {
    const ids = lstore.get<string[]>('labels', []);
    const prev = $('#lb-prev');
    if (!prev) return;
    $('#lb-act')!.classList.toggle('hidden', !ids.length);
    $('#lb-clear')!.classList.toggle('hidden', !ids.length);
    if (!ids.length) {
      $('#lb-count')!.textContent = '';
      setHtml(prev, html`<div class="panel muted small" style="grid-column:1/-1">Список пуст. Добавьте пластинки кодом или ящиком.</div>`);
      canvases = [];
      return;
    }
    setHtml(prev, spinner());
    let data: LabelData[];
    try { data = await api<LabelData[]>('/labels', { body: { ids } }); }
    catch (e) { setHtml(prev, html`<div class="panel warn">${(e as Error).message}</div>`); return; }
    const found = new Set(data.map(x => x.id));
    const lost = ids.filter(id => !found.has(id));
    if (lost.length) { lstore.set('labels', ids.filter(id => found.has(id))); toast(`Не найдены: ${lost.join(', ')}`, 'error'); }
    canvases = [];
    for (const L of data) {
      const cv = await drawLabel(L, opt);
      const n = opt.perCopy ? Math.max(1, cat.get(L.id)?.qty || 0) : 1;
      for (let k = 0; k < n; k++) canvases.push({ id: L.id, cv, n });
    }
    const total = canvases.length;
    $('#lb-count')!.textContent = `${total} ${plural(total, 'этикетка', 'этикетки', 'этикеток')}`;
    setHtml(prev, html`${data.map(L => {
      const c = canvases.find(x => x.id === L.id)!;
      return html`<figure class="lbl"><img src="${c.cv.toDataURL('image/png')}" alt="Этикетка ${L.id}: ${L.artist}, ${L.album}">
        <figcaption class="muted small">${L.id}${c.n > 1 ? ` × ${c.n}` : ''}</figcaption>
        <button class="x" data-rm="${L.id}" aria-label="Убрать ${L.id}">×</button></figure>`;
    })}`);
    $$('[data-rm]', prev).forEach(b => b.addEventListener('click', () => {
      lstore.set('labels', lstore.get<string[]>('labels', []).filter(id => id !== b.dataset.rm)); render();
    }));
  }
  function addCode(code: string) {
    let r = cat.get(normCode(code));
    if (!r && looksLikeBarcode(code)) { const f = findByBarcode(cat.all(), code); if (f.length === 1) r = f[0]; }
    if (!r) { beep(false); toast(`Код ${normCode(code) || code} не найден`, 'error'); return; }
    addToLabels([r.id]); beep(true); render();
  }
  // поиск по каталогу на телефоне: код и штрихкод (в том числе USB-сканером) или исполнитель и альбом — выпадающий список
  const q = $('#lb-q') as HTMLInputElement, ac = $('#lb-ac') as HTMLUListElement;
  let found: cat.Rec[] = [], active = -1, last = { v: '', t: 0 };
  const close = () => { ac.classList.add('hidden'); q.setAttribute('aria-expanded', 'false'); q.removeAttribute('aria-activedescendant'); active = -1; };
  const paint = () => {
    const inList = new Set(lstore.get<string[]>('labels', []));
    setHtml(ac, html`${found.map((r, i) => html`<li role="option" id="ac-${i}" aria-selected="${i === active}" data-i="${i}" class="${i === active ? 'on' : ''}">
      <span><b>${r.artist}</b>${r.album ? ' — ' + r.album : ''}</span>
      <span class="muted small">${[r.id, r.box && boxName(r.box), r.qty + ' шт.', inList.has(r.id) && 'уже в списке'].filter(Boolean).join(', ')}</span></li>`)}`);
    ac.classList.toggle('hidden', !found.length);
    q.setAttribute('aria-expanded', String(found.length > 0));
    if (active >= 0) q.setAttribute('aria-activedescendant', 'ac-' + active); else q.removeAttribute('aria-activedescendant');
  };
  const pickIdx = (i: number) => {
    const r = found[i]; if (!r) return;
    addToLabels([r.id]); beep(true); toast(`${r.id} — в списке на печать`);
    q.value = ''; found = []; close(); render(); q.focus();
  };
  q.addEventListener('input', () => {
    const v = q.value.trim();
    active = -1;
    found = v.length >= 2 ? searchCatalog(cat.all().filter(r => !r.archived), { q: v, stock: 'all', limit: 8 }).items : [];
    paint();
  });
  q.addEventListener('keydown', e => {
    if (!found.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); active = (active + 1) % found.length; paint(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = active <= 0 ? found.length - 1 : active - 1; paint(); }
    else if (e.key === 'Escape') { close(); }
  });
  q.addEventListener('blur', () => setTimeout(close, 150));
  q.addEventListener('focus', () => { if (found.length) paint(); });
  ac.addEventListener('pointerdown', e => e.preventDefault());   // не терять фокус поля при нажатии на строку
  ac.addEventListener('click', e => { const li = (e.target as HTMLElement).closest<HTMLElement>('[data-i]'); if (li) pickIdx(Number(li.dataset.i)); });
  $('#lb-find')!.addEventListener('submit', e => {
    e.preventDefault();
    const v = q.value.trim();
    if (!v) return;
    if (active >= 0) return pickIdx(active);
    const now = Date.now();
    if (v === last.v && now - last.t < 1000) { q.value = ''; return; }   // двойной скан USB-сканера
    last = { v, t: now };
    // код наклейки или штрихкод — сразу; иначе единственная найденная пластинка
    const byCode = cat.get(normCode(v)) || (looksLikeBarcode(v) ? (findByBarcode(cat.all(), v).length === 1 ? findByBarcode(cat.all(), v)[0] : null) : null);
    if (byCode) { q.value = ''; found = []; close(); addToLabels([byCode.id]); beep(true); render(); return; }
    if (found.length === 1) return pickIdx(0);
    if (found.length > 1) { toast('Выберите пластинку в списке'); active = 0; paint(); return; }
    addCode(v);
  });
  $('#lb-box')!.addEventListener('change', e => {
    const box = (e.target as HTMLSelectElement).value;
    if (!box) return;
    const list = cat.all().filter(r => r.box === box && !r.archived).sort((a, b) => a.id.localeCompare(b.id));
    addToLabels(list.map(r => r.id));
    (e.target as HTMLSelectElement).value = '';
    toast(`Добавлено из ящика «${boxName(box)}»: ${list.length}`);
    render();
  });
  $('#o-price')!.addEventListener('change', e => { opt.price = (e.target as HTMLInputElement).checked; saveOpt(); render(); });
  $('#o-copy')!.addEventListener('change', e => { opt.perCopy = (e.target as HTMLInputElement).checked; saveOpt(); render(); });
  $$('#o-dpi [data-v]').forEach(b => b.addEventListener('click', () => {
    opt.dpi = Number(b.dataset.v); saveOpt();
    $$('#o-dpi [data-v]').forEach(x => x.setAttribute('aria-pressed', String(x === b))); render();
  }));
  $('#lb-clear')!.addEventListener('click', async () => { if (await confirmDialog('Очистить список этикеток?', { ok: 'Очистить', danger: true })) { lstore.set('labels', []); render(); } });
  $('#lb-print')!.addEventListener('click', () => printLabelImages(canvases.map(c => c.cv.toDataURL('image/png'))));
  $('#lb-save')!.addEventListener('click', async () => {
    const files = await Promise.all(canvases.map((c, i) => new Promise<File>(res => c.cv.toBlob(b => res(new File([b!], `${c.id}${c.n > 1 ? '-' + (i + 1) : ''}.png`, { type: 'image/png' }))))));
    const uniq = files.filter((f, i) => files.findIndex(x => x.name === f.name) === i);
    if (navigator.canShare && navigator.canShare({ files: uniq })) {
      try { await navigator.share({ files: uniq, title: 'Этикетки Канавка' }); return; } catch (e) { if ((e as Error).name === 'AbortError') return; }
    }
    for (const f of uniq) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(f); a.download = f.name; document.body.append(a); a.click(); a.remove();
      await new Promise(r => setTimeout(r, 350));
    }
  });
  render();
}
