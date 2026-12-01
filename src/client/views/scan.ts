// Сканер и накопитель. Каждый скан кладёт пластинку в накопитель; повторный скан той же — ещё экземпляр.
// Потом одной операцией: продажа (с местом продажи), списание или приход. Накопитель хранится в телефоне
// и переживает закрытие приложения. Пластинки ищутся в копии каталога на телефоне — мгновенно и без сети.
import { $, $$, beep, bindChips, html, lstore, money, plural, setHtml, sstore, spinner, toast, when } from '../lib/dom.js';
import { api, ApiError, NET_MSG, newOpId } from '../lib/api.js';
import * as cat from '../lib/catalog.js';
import { confirmDialog } from '../lib/dialog.js';
import { codeInput, startScanner } from '../lib/scanner.js';
import { reservedFor } from './orders.js';
import { findByBarcode } from '../../shared/catalog.js';
import { CASSETTE_ID, CODE_RE, MAX_DISCOUNT, UNTRACKED, UNTRACKED_ID, discounted, fmtCert, isUntracked, looksLikeBarcode, normCert, normCode, type UntrackedId } from '../../shared/codes.js';
import { GRADES, OWN, S, addToLabels, isCashier, boxName, bindBoxRemind, bindSegmented, segmented, bindBoxSelect, boxSelect, lastBox, readBox, rememberBox, cover, ownName, setTitle, srcChips, srcName, sticker, view } from '../state.js';

const OPS: Record<string, string> = { sale: 'Продажа', writeoff: 'Списание', receipt: 'Приход' };
// free — без учёта («Мелодия», кассета): строка с ценой, остаток не проверяется; key различает такие строки между собой
interface Item { id: string; artist: string; album: string; thumb: string | null; cover: string | null; qty: number; price: number | null; count: number; free?: boolean; key?: string }
const keyOf = (it: Item) => it.key || it.id;

export async function viewScan() {
  setTitle('Сканер', 'scan');
  let items = lstore.get<Item[]>('basket', []);
  const cashier = isCashier();   // продавец: только продажа, без прихода, списания и новых карточек
  let op = cashier ? 'sale' : lstore.get('basket-op', 'sale');
  let src = lstore.get('basket-src', 'shop');
  let note = '', fresh: string | null = null, busy = false, focusPrice: string | null = null;
  // скидка на весь чек, %: 0 — без скидки; цена строк уменьшается и округляется до рубля (так же считает сервер)
  let disc = Number(lstore.get('basket-disc', 0)) || 0;
  // номер операции накопителя: тот же при повторе после обрыва связи, новый — как только накопитель изменился
  let opId = lstore.get('basket-opid', '') || newOpId();
  const changed = () => { opId = newOpId(); lstore.set('basket-opid', opId); };
  setHtml(view(), html`<div class="stack">
    <div class="scanner" id="cam"></div>
    ${codeInput(code => add(code), 'Наклейка KN/SD или штрихкод конверта', 'Добавить')}
    <div class="grid2 free-add">
      <button type="button" class="btn block mel-add" id="mel-add">+ ${UNTRACKED.MELODIYA.name}<span class="muted small">без учёта</span></button>
      <button type="button" class="btn block mel-add" id="cas-add">+ ${UNTRACKED.CASSETTE.name}<span class="muted small">без учёта</span></button>
    </div>
    <div id="pick"></div>
    <div id="bk"></div>
  </div>`);

  const save = () => { lstore.set('basket', items); lstore.set('basket-opid', opId); };
  // оплата подарочным сертификатом: код и что о нём ответил сервер (остаток, срок)
  let certCode = '';
  let certInfo: { balance: number; active: boolean; expired: boolean; code_fmt: string } | null = null, certErr = '';
  const certLine = () => {
    const el = $('#bk-cert-line');
    if (!el) return;
    const t = totals();
    const used = certInfo?.active ? Math.min(certInfo.balance, t.sum) : 0;
    el.textContent = certErr ? certErr
      : !certInfo ? (certCode ? 'Код — 12 букв и цифр' : 'Код с сертификата: спишется в счёт чека')
      : !certInfo.active ? (certInfo.expired ? 'Срок сертификата истёк' : 'Сертификат уже использован полностью')
      : `Остаток ${money(certInfo.balance)}: спишем ${money(used)}, ${t.sum - used > 0 ? 'к доплате ' + money(t.sum - used) : 'доплата не нужна'}`;
    el.classList.toggle('bad', !!certErr || (!!certInfo && !certInfo.active));
  };
  async function checkCert() {
    certInfo = null; certErr = '';
    const code = normCert(certCode);
    if (code.length === 12) {
      try { certInfo = await api('/certs/' + code); } catch (e) { certErr = (e as Error).message; }
      if (normCert(certCode) !== code) return;   // пока ждали ответ, код изменили
    }
    certLine(); updateGo();
  }
  const d = () => (op === 'sale' ? disc : 0);
  const totals = () => ({
    copies: items.reduce((a, x) => a + x.count, 0),
    full: items.reduce((a, x) => a + x.count * (x.price || 0), 0),
    sum: items.reduce((a, x) => a + x.count * discounted(x.price || 0, d()), 0),
  });
  const short = (it: Item) => !it.free && op !== 'receipt' && it.count > it.qty;
  const freeBlocked = () => op !== 'sale' && items.some(x => x.free);
  const noPrice = (it: Item) => op === 'sale' && it.price == null;
  const goText = () => {
    const t = totals();
    if (op === 'sale') return `Продать ${t.copies} шт. на ${money(t.sum)}${d() ? ` (скидка ${d()}%)` : ''}`;
    if (op === 'writeoff') return `Списать ${t.copies} шт.`;
    return `Оприходовать ${t.copies} шт.`;
  };
  const updateGo = () => {
    const b = $('#bk-go') as HTMLButtonElement | null;
    if (!b) return;
    b.textContent = goText();
    b.disabled = busy || items.some(short) || items.some(noPrice) || freeBlocked()
      || (op === 'sale' && !!certCode && !(certInfo?.active));
    $('#bk-noprice')?.classList.toggle('hidden', !items.some(noPrice));
    const t = totals();
    $('#bk-sum')!.textContent = `${items.length} ${plural(items.length, 'позиция', 'позиции', 'позиций')}, ${t.copies} шт.${op === 'sale' ? ', ' + money(t.sum) : ''}`;
    const dl = $('#bk-disc-line');
    if (dl) dl.textContent = d() ? `${money(t.full)} − ${d()}% = ${money(t.sum)}, скидка ${money(t.full - t.sum)}` : '';
    certLine();
  };

  function render() {
    const bk = $('#bk');
    if (!bk) return;
    $('#cam')!.classList.toggle('compact', items.length > 0);   // камера ниже, чтобы кнопки были ближе
    const lr = lstore.get<{ key: string; text: string; at: number } | null>('last-receipt', null);
    const lastBox = lr && Date.now() - lr.at < 864e5 ? html`<a class="panel row last-rc" href="#/receipt/${lr.key}"><span class="grow"><span class="muted small">Последняя операция, ${when(lr.at)}</span><br><b>${lr.text}</b></span><span class="btn small">Чек</span></a>` : '';
    if (!items.length) {
      setHtml(bk, html`${lastBox}<div class="panel empty-note">
        <b>Накопитель пуст</b>
        <p class="muted small">Сканируйте наклейки KN/SD или заводской штрихкод на конверте: пластинка появится здесь. ${cashier ? 'Потом продайте всё разом.' : 'Потом продайте, спишите или оприходуйте всё разом.'} Повторный скан добавит ещё экземпляр.</p>
        <p class="muted small">«+ ${UNTRACKED.MELODIYA.name}» и «+ ${UNTRACKED.CASSETTE.name}» — без наклейки и учёта: появится строка, впишите цену.</p>
        ${cashier ? '' : html`<p class="muted small">Новая пластинка, которой нет в базе: отсканируйте штрихкод на конверте, выберите издание на Discogs, укажите цену и состояние — карточка заполнится сама, а этикетка встанет в печать.</p>`}</div>`);
      return;
    }
    const anyShort = items.some(short);
    setHtml(bk, html`<div class="panel flush basket">
      <div class="bk-head row"><div class="grow"><b>Накопитель</b><div class="muted small" id="bk-sum"></div></div>
        <button class="btn ghost small danger" id="bk-reset">Сбросить</button></div>
      <ul class="list">${items.map((it, i) => html`<li class="bk-item${keyOf(it) === fresh ? ' fresh' : ''}${short(it) ? ' short' : ''}${it.free ? ' free' : ''}">
        ${it.free ? html`<div class="cover mel" aria-hidden="true">${isUntracked(it.id) ? UNTRACKED[it.id].mark : 'М'}</div>` : cover(it)}
        ${it.free ? html`<div class="t"><div class="artist">${it.artist}</div><div class="album">${it.album}</div><div class="meta">без кода, остаток не ведётся</div></div>`
          : html`<a class="t" href="#/r/${encodeURIComponent(it.id)}"><div class="artist">${it.artist}</div><div class="album">${it.album}</div>
          <div class="meta">${it.id}, в наличии ${it.qty}${short(it) ? ', не хватает' : ''}</div></a>`}
        <button class="x" data-del="${i}" aria-label="Убрать ${it.artist} из накопителя">×</button>
        <div class="bk-ctl">
          <div class="stepper"><button type="button" data-dec="${i}" aria-label="Меньше">−</button><span>${it.count}</span><button type="button" data-inc="${i}" aria-label="Больше">+</button></div>
          ${op === 'sale' ? html`<label class="price-in"><input class="input" data-price="${i}" inputmode="numeric" value="${it.price ?? ''}" aria-label="Цена за штуку"><span>₽</span></label>` : ''}
        </div>
      </li>`)}</ul>
      <div class="bk-foot stack">
        ${cashier ? '' : html`<div class="mode three" id="bk-op" role="group" aria-label="Операция">${Object.entries(OPS).map(([k, v]) => html`<button type="button" data-v="${k}" aria-pressed="${k === op}">${v}</button>`)}</div>`}
        ${op === 'sale' ? srcChips('bk-src', src) : ''}
        ${op === 'sale' ? html`<div class="disc-row"><label class="price-in disc-in"><input class="input" id="bk-disc" inputmode="numeric" maxlength="2" value="${disc || ''}" placeholder="0" aria-label="Скидка на весь чек, процентов"><span>%</span></label>
          <div class="grow"><b>Скидка на чек</b><div class="muted small" id="bk-disc-line"></div></div></div>
        <details class="cert-pay" id="bk-cert-box" ${certCode ? 'open' : ''}><summary>Оплата сертификатом</summary>
          <input class="input" id="bk-cert" value="${certCode}" maxlength="20" autocapitalize="characters" autocomplete="off" spellcheck="false" placeholder="XXXX-XXXX-XXXX" aria-label="Код подарочного сертификата">
          <div class="muted small" id="bk-cert-line"></div></details>` : ''}
        <input class="input" id="bk-note" value="${note}" maxlength="300" placeholder="${op === 'writeoff' ? 'Причина списания: брак, потеря…' : 'Комментарий, необязательно'}" aria-label="Комментарий">
        <div class="warn hidden" id="bk-noprice">Укажите цену у всех пластинок: без цены продажу не записать.</div>
        ${freeBlocked() ? html`<div class="warn">«Мелодия» и кассеты без учёта — только для продажи. Уберите эти строки или выберите «Продажа».</div>` : ''}
        ${anyShort ? html`<div class="warn">У отмеченных пластинок в наличии меньше, чем в накопителе. Уменьшите количество или проверьте остаток.</div>` : ''}
        <button class="btn big block ${op === 'sale' ? 'sale' : 'primary'}" id="bk-go"></button>
        ${cashier || !items.some(x => !x.free) ? '' : html`<button class="btn block" id="bk-labels">Этикетки для этих пластинок</button>`}
      </div>
    </div>`);
    updateGo();
    if (focusPrice) { const i = items.findIndex(x => keyOf(x) === focusPrice); focusPrice = null; ($(`[data-price="${i}"]`, bk) as HTMLInputElement | null)?.focus(); }
    $('#bk-reset')!.addEventListener('click', async () => {
      if (items.length > 1 && !(await confirmDialog('Очистить накопитель?', { ok: 'Очистить', danger: true }))) return;
      items = []; note = ''; changed(); save(); render();
    });
    $$('[data-del]', bk).forEach(b => b.addEventListener('click', () => { items.splice(Number(b.dataset.del), 1); changed(); save(); render(); }));
    $$('[data-inc]', bk).forEach(b => b.addEventListener('click', () => { items[Number(b.dataset.inc)].count++; changed(); save(); render(); }));
    $$('[data-dec]', bk).forEach(b => b.addEventListener('click', () => {
      const i = Number(b.dataset.dec), it = items[i];
      if (it.count > 1) it.count--; else items.splice(i, 1);
      changed(); save(); render();
    }));
    $$<HTMLInputElement>('[data-price]', bk).forEach(inp => inp.addEventListener('input', () => {
      const v = inp.value.replace(/[^\d]/g, '');
      items[Number(inp.dataset.price)].price = v === '' ? null : Number(v);
      changed(); save(); updateGo();
    }));
    $$('#bk-op [data-v]').forEach(b => b.addEventListener('click', () => { op = b.dataset.v!; lstore.set('basket-op', op); changed(); render(); }));
    if (op === 'sale') bindChips('bk-src', v => { src = v; lstore.set('basket-src', v); changed(); });
    $('#bk-note')!.addEventListener('input', e => { note = (e.target as HTMLInputElement).value; changed(); });
    $('#bk-disc')?.addEventListener('input', e => {
      const inp = e.target as HTMLInputElement;
      const v = inp.value.replace(/\D/g, '').slice(0, 2);
      if (v !== inp.value) inp.value = v;
      disc = Math.min(MAX_DISCOUNT, Number(v) || 0);
      lstore.set('basket-disc', disc);
      changed(); updateGo();
    });
    $('#bk-cert')?.addEventListener('input', e => {
      const inp = e.target as HTMLInputElement;
      const v = fmtCert(normCert(inp.value).slice(0, 12));
      if (v !== inp.value) inp.value = v;
      certCode = v;
      checkCert();
    });
    $('#bk-labels')?.addEventListener('click', () => { addToLabels(items.filter(x => !x.free).map(x => x.id)); location.hash = '#/labels'; });
    $('#bk-go')!.addEventListener('click', go);
  }

  async function go() {
    if (busy || !items.length) return;
    const t = totals();
    if (op === 'writeoff' && !(await confirmDialog(`Списать ${t.copies} шт.?`, { ok: 'Списать', danger: true }))) return;
    busy = true; updateGo();
    try {
      const cert = op === 'sale' && normCert(certCode) ? normCert(certCode) : undefined;
      const out = await api<{ receipt: string; cert?: { used: number; left: number }; to_pay?: number }>('/moves', { body: { kind: op, items: items.map(x => ({ id: x.id, count: x.count, price: x.price })), note, source: op === 'sale' ? src : undefined, discount: d() || undefined, cert }, opId });
      lstore.set('last-receipt', { key: out.receipt, text: goText().replace(/^Продать/, 'Продано').replace(/^Списать/, 'Списано').replace(/^Оприходовать/, 'Оприходовано'), at: Date.now() });
      toast(op === 'sale' ? `Продано ${t.copies} шт. на ${money(t.sum)}${d() ? `, скидка ${d()}%` : ''}, ${srcName(src)}${out.cert ? `. Сертификатом ${money(out.cert.used)}, к доплате ${money(out.to_pay || 0)}; на сертификате осталось ${money(out.cert.left)}` : ''}` : op === 'writeoff' ? `Списано ${t.copies} шт.` : `Оприходовано ${t.copies} шт.`);
      items = []; note = ''; fresh = null; disc = 0; lstore.set('basket-disc', 0); certCode = ''; certInfo = null; certErr = ''; changed(); save();
      cat.sync().catch(() => undefined);
    } catch (e) {
      toast((e as Error).message, 'error');
      await refreshQty();
    }
    busy = false; render();
  }

  // ----- что делать с отсканированным: наклейка, заводской штрихкод из базы или новая пластинка -----
  const pickBox = () => $('#pick');
  const closePick = () => setHtml(pickBox(), '');
  async function add(raw: string) {
    const code = normCode(raw);
    const local = cat.get(code);
    if (local && !local.archived) { closePick(); return putInBasket(local); }
    if (looksLikeBarcode(raw)) {
      const found = findByBarcode(cat.all(), raw);
      // приход по заводскому штрихкоду: та же пластинка может прийти в другом состоянии — спросить
      if (found.length && op === 'receipt') { beep(true); return showChoice({ barcode: raw.replace(/\D/g, ''), records: found }); }
      if (found.length === 1) { closePick(); return putInBasket(found[0]); }
      if (found.length > 1) { beep(true); return showChoice({ barcode: raw.replace(/\D/g, ''), records: found }); }
    }
    // в копии каталога нет: спросим сервер (могли добавить только что) и Discogs
    let res: any;
    try { res = await api('/scan/' + encodeURIComponent(String(raw).trim())); }
    catch (e) {
      beep(false);
      toast(e instanceof ApiError && e.status === 0 ? `Код ${code || raw} не найден в сохранённом каталоге. ${NET_MSG}` : (e as Error).message, 'error');
      return;
    }
    if (res.kind === 'record') {
      cat.put(res.record);
      if (res.moved_from) toast(`${res.moved_from} переведена: теперь ${res.record.id}. Замените наклейку`);
      if (op === 'receipt' && looksLikeBarcode(raw)) { beep(true); return showChoice({ barcode: raw.replace(/\D/g, ''), records: [res.record] }); }
      closePick(); return putInBasket(res.record);
    }
    beep(res.kind !== 'none');
    if (res.kind === 'records') return showChoice(res);
    if (res.kind === 'discogs' && !cashier) return showDiscogs(res.barcode, res.candidates);
    if (res.kind === 'discogs') return showNone({ code: res.barcode, reason: 'Штрихкода нет в базе' });
    showNone(res);
  }

  // «+ Мелодия», «+ Кассета»: новая строка, у каждой своя цена. Остаток не проверяется, в чеке и отчётах — «Мелодия» или «Кассета».
  function addFree(id: UntrackedId = UNTRACKED_ID) {
    const u = UNTRACKED[id];
    if (op !== 'sale') { op = 'sale'; lstore.set('basket-op', op); toast(`${u.name} — только продажа: режим переключён на «Продажа»`); }
    const key = id + '#' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    items.unshift({ id, key, artist: u.name, album: u.album, thumb: null, cover: null, qty: 0, price: null, count: 1, free: true });
    fresh = key; focusPrice = key;
    changed(); save(); render();
  }

  function putInBasket(r: cat.Rec | Item) {
    const i = items.findIndex(x => x.id === r.id && !x.free);
    let it: Item;
    if (i >= 0) { [it] = items.splice(i, 1); it.count++; it.qty = r.qty; }
    else it = { id: r.id, artist: r.artist, album: r.album, thumb: r.thumb, cover: r.cover, qty: r.qty, price: r.price, count: 1 };
    items.unshift(it);
    fresh = r.id;
    beep(!short(it));
    if (short(it)) toast(`${r.artist}: в наличии ${r.qty} шт.`, 'error');
    else if (op === 'sale' && reservedFor(r.id)) toast(`${r.id} забронирована в заказе №${reservedFor(r.id)} с сайта — проверьте «Заказы»`, 'error');
    changed(); save(); render();
  }

  // по заводскому штрихкоду в базе уже есть пластинка (или несколько копий в разном состоянии, с разными наклейками).
  // При приходе: то же состояние — +1 в карточку; другое — новая карточка с новым кодом, своей ценой и состоянием.
  function showChoice(res: { barcode: string; records: cat.Rec[] }) {
    const rec = op === 'receipt';
    const n = res.records.length;
    const meta = (r: cat.Rec) => [r.id, r.condition ? 'состояние ' + r.condition : 'состояние не указано', r.box && boxName(r.box)].filter(Boolean).join(', ');
    setHtml(pickBox(), html`<div class="panel stack pick">
      <div class="row"><div class="grow"><b>${n === 1 ? 'Эта пластинка уже есть в базе' : `В базе ${n} ${plural(n, 'пластинка', 'пластинки', 'пластинок')} с этим штрихкодом`}</b>
        <div class="muted small">${rec ? 'Что сделать с отсканированной пластинкой?' : `${res.barcode}. Выберите нужную по наклейке или состоянию.`}</div></div>
        <button class="x" id="pk-close" aria-label="Закрыть">×</button></div>
      ${rec ? html`<ul class="choice">${res.records.map(r => html`<li class="choice-row">
          <div class="item static">${cover(r)}<div class="t"><div class="artist">${r.artist}</div><div class="album">${r.album}</div><div class="meta">${meta(r)}</div></div>${sticker(r)}</div>
          <button class="btn primary block pick-rec" data-id="${r.id}">Оприходовать в ${r.id} (+1)</button>
        </li>`)}</ul>
        <div class="grid2 choice-alt">
          <button class="btn block" id="pk-new">Другое состояние</button>
          <button class="btn block" id="pk-rel">Другой релиз</button>
        </div>
        <p class="muted small hint">«Другое состояние» — та же пластинка, новая карточка с новым кодом. «Другой релиз» — другое издание с Discogs (другой год, страна, лейбл).</p>`
      : html`<ul class="list">${res.records.map(r => html`<li><button class="item pick-rec" data-id="${r.id}">${cover(r)}
          <div class="t"><div class="artist">${r.artist}</div><div class="album">${r.album}</div><div class="meta">${meta(r)}</div></div>${sticker(r)}</button></li>`)}</ul>
        ${cashier ? '' : html`<button class="btn block" id="pk-new">Это другая копия: оприходовать новую</button>`}`}
      <div id="qf-wrap"></div>
    </div>`);
    $('#pk-close')!.addEventListener('click', closePick);
    $$('.pick-rec').forEach(b => b.addEventListener('click', () => {
      const r = res.records.find(x => x.id === b.dataset.id)!;
      putInBasket(r); closePick();
      if (rec) toast(`${r.id}: +1 в накопитель прихода`);
    }));
    const otherRelease = async () => {
      setHtml(pickBox(), html`<div class="panel">${spinner()}</div>`);
      try {
        const known = new Set(res.records.map(r => r.discogs_id).filter(Boolean));
        const list = (await api<any[]>('/discogs/barcode/' + res.barcode)).filter(c => !known.has(c.id));
        showDiscogs(res.barcode, list);
      } catch (e) { toast((e as Error).message, 'error'); closePick(); }
    };
    $('#pk-rel')?.addEventListener('click', otherRelease);
    $('#pk-new')?.addEventListener('click', async () => {
      // релиз Discogs уже известен по карточке — сразу короткая форма: состояние, цена, ящик
      const known = res.records.find(r => r.discogs_id);
      if (known) {
        $$('.choice-alt, .pick-rec, #pk-new, .choice-alt + .hint').forEach(x => x.classList.add('hidden'));
        quickForm(Number(known.discogs_id), res.barcode, res.records.map(r => r.condition).filter(Boolean));
        return;
      }
      otherRelease();
    });
  }

  // пластинки нет в базе: релизы Discogs по штрихкоду (или по исполнителю и альбому) и короткая форма прихода
  function showDiscogs(barcode: string, cands: any[]) {
    const vinyl = cands.filter(c => /vinyl/i.test(c.format));
    const list = vinyl.length ? vinyl : cands;
    setHtml(pickBox(), html`<div class="panel stack pick">
      <div class="row"><div class="grow"><b>Новая пластинка</b><div class="muted small">${barcode ? `Штрихкод ${barcode} в базе не найден. ` : ''}${list.length ? 'Выберите издание на Discogs:' : barcode ? 'По штрихкоду на Discogs ничего нет — найдите по исполнителю и альбому.' : ''}</div></div>
        <button class="x" id="pk-close" aria-label="Закрыть">×</button></div>
      <div id="rel-wrap"></div>
      <details id="pk-name" ${list.length ? '' : 'open'}>
        <summary>${list.length ? 'Нет нужного издания — искать по исполнителю и альбому' : 'Поиск по исполнителю и альбому'}</summary>
        <form class="stack" id="pk-nf" style="margin-top:8px">
          <div class="grid2">
            <label class="field"><span>Исполнитель</span><input class="input" name="artist" autocomplete="off" placeholder="Например, Кино"></label>
            <label class="field"><span>Альбом</span><input class="input" name="album" autocomplete="off" placeholder="Например, Группа крови"></label></div>
          <button class="btn primary block" id="pk-nf-go">Найти на Discogs</button>
        </form>
      </details>
      <div id="qf-wrap"></div>
      <a class="btn block ghost" href="#/new" id="pk-manual">Добавить вручную, без Discogs</a>
    </div>`);
    $('#pk-close')!.addEventListener('click', closePick);
    $('#pk-manual')!.addEventListener('click', () => sstore.set('new-barcode', barcode));
    const showList = (l: any[]) => {
      setHtml($('#rel-wrap'), l.length ? html`<ul class="list rel-list">${l.map(c => html`<li><button class="item rel" data-id="${c.id}">
        ${c.thumb ? html`<div class="cover"><img src="${c.thumb}" alt="" loading="lazy" referrerpolicy="no-referrer"></div>` : html`<div class="cover empty" aria-hidden="true"></div>`}
        <div class="t"><div class="artist">${c.title}</div><div class="meta">${[c.year, c.country, c.label, c.catno].filter(Boolean).join(', ')}</div><div class="meta">${c.format}</div></div></button></li>`)}</ul>` : '');
      setHtml($('#qf-wrap'), '');
      $$('.rel').forEach(b => b.addEventListener('click', () => {
        $$('.rel').forEach(x => x.classList.toggle('sel', x === b));
        quickForm(Number(b.dataset.id), barcode);
      }));
      if (l.length === 1) ($('.rel') as HTMLButtonElement).click();
    };
    showList(list);
    $('#pk-nf')!.addEventListener('submit', async e => {
      e.preventDefault();
      const f = new FormData(e.target as HTMLFormElement);
      const artist = String(f.get('artist') || '').trim(), album = String(f.get('album') || '').trim();
      if (!artist && !album) { toast('Впишите исполнителя или альбом', 'error'); return; }
      const btn = $('#pk-nf-go') as HTMLButtonElement;
      btn.disabled = true;
      setHtml($('#rel-wrap'), spinner());
      try {
        const l = await api<any[]>('/discogs/search?' + new URLSearchParams({ artist, album }));
        if (!l.length) setHtml($('#rel-wrap'), html`<p class="muted">На Discogs ничего не нашлось. Попробуйте только альбом или другое написание (латиницей).</p>`);
        else { showList(l); ($('#pk-name') as HTMLDetailsElement).open = false; }
      } catch (er) { setHtml($('#rel-wrap'), ''); toast((er as Error).message, 'error'); }
      finally { btn.disabled = false; }
    });
    if (!list.length) ($('#pk-nf [name=artist]') as HTMLInputElement).focus();
  }

  function quickForm(releaseId: number, barcode: string, have: string[] = []) {
    const qf = { series: 'KN', box: '', lbl: true, ...lstore.get('qf', {}) };
    let media = '', sleeve = '';
    const qOp = newOpId();
    setHtml($('#qf-wrap'), html`<form class="stack qf" id="qf" novalidate>
      ${have.length ? html`<p class="warn small" style="margin:0">Уже в базе: ${have.join(', ')}. Выберите состояние этой пластинки — она получит новый код.</p>` : ''}
      <div class="field"><span>Чья пластинка</span><div class="mode" id="qf-ser" role="group" aria-label="Серия кода">
        ${Object.entries(OWN()).map(([k, v]) => html`<button type="button" data-v="${k}" aria-pressed="${k === qf.series}">${v}, ${k}</button>`)}</div></div>
      ${segmented('qf-media', 'Пластинка *', GRADES, '')}
      ${segmented('qf-sleeve', 'Конверт *', GRADES, '')}
      <div class="grid2">
        <label class="field"><span>Цена, ₽<span class="bad" aria-hidden="true"> *</span></span><input class="input" name="price" inputmode="numeric" pattern="\\d+" aria-required="true"></label>
        <label class="field"><span>Количество</span><input class="input" name="qty" inputmode="numeric" pattern="\\d+" value="1"></label></div>
      <label class="switch"><span>Добавить в очередь печати этикеток</span><input type="checkbox" id="qf-lbl" ${qf.lbl ? 'checked' : ''}></label>
      <div class="box-pick remind">${boxSelect(lastBox() || qf.box)}</div>
      <button class="btn primary big block" id="qf-go">Оприходовать</button>
    </form>`);
    bindBoxSelect($('#qf')!);
    bindBoxRemind($('#qf')!);
    bindChips('qf-ser', v => { qf.series = v; });
    bindSegmented($('#qf')!, 'qf-media', v => { media = v; $('#qf-media')!.classList.remove('invalid'); });
    bindSegmented($('#qf')!, 'qf-sleeve', v => { sleeve = v; $('#qf-sleeve')!.classList.remove('invalid'); });
    ($('#qf [name=price]') as HTMLInputElement).focus();
    $('#qf')!.addEventListener('submit', async e => {
      e.preventDefault();
      if (!media || !sleeve) {
        $(media ? '#qf-sleeve' : '#qf-media')!.classList.add('invalid');
        toast(media ? 'Выберите состояние конверта' : 'Выберите состояние пластинки', 'error'); return;
      }
      const pi = $('#qf [name=price]') as HTMLInputElement;
      if (!/^\d[\d\s]*$/.test(pi.value.trim())) { pi.classList.add('invalid'); pi.focus(); toast('Укажите цену — целое число рублей', 'error'); return; }
      const f = new FormData(e.target as HTMLFormElement);
      qf.box = readBox(f); rememberBox(qf.box); qf.lbl = ($('#qf-lbl') as HTMLInputElement).checked;
      lstore.set('qf', qf);
      const btn = $('#qf-go') as HTMLButtonElement;
      btn.disabled = true;
      try {
        const r = await api<cat.Rec>('/records/from-discogs', { opId: qOp, body: {
          releaseId, barcode, series: qf.series, price: f.get('price'), qty: f.get('qty'), box: qf.box,
          condition: [media, sleeve].filter(Boolean).join('/'),
        } });
        cat.put(r);
        if (qf.lbl) addToLabels([r.id]);
        beep(true);
        setHtml(pickBox(), html`<div class="panel stack pick done">
          <div class="result">${cover(r)}<div class="grow"><b>Оприходовано: ${r.id}</b><div>${r.artist}, ${r.album}</div>
            <div class="muted small">${ownName(r.id)}, ${r.qty} шт., ${money(r.price)}${r.condition ? ', ' + r.condition : ''}${qf.lbl ? '. Этикетка в списке на печать' : ''}</div></div></div>
          <div class="actions"><a class="btn primary" href="#/labels">Печать</a><a class="btn" href="#/r/${encodeURIComponent(r.id)}">Карточка</a></div>
          <p class="muted small" style="margin:0">Сканируйте следующую пластинку.</p>
        </div>`);
      } catch (er) { toast((er as Error).message, 'error'); btn.disabled = false; }
    });
  }

  function showNone(res: { code?: string; reason?: string }) {
    const code = res.code || '';
    const looksOurs = CODE_RE.test(code);
    setHtml(pickBox(), html`<div class="panel warn stack pick">
      <div class="row"><b class="grow">${res.reason || 'Не найдено'}</b><button class="x" id="pk-close" aria-label="Закрыть">×</button></div>
      ${cashier ? html`<span class="small">Проверьте наклейку или введите код вручную. Новые пластинки заводит сотрудник.</span>` : looksOurs ? html`<a class="btn block" href="#/new" id="pk-create">Создать пластинку с кодом ${code}</a>` : html`<span class="small">Проверьте наклейку или введите код вручную.</span>`}
      ${S.me?.discogs && !looksOurs && !cashier ? html`<button type="button" class="btn block" id="pk-byname">Новая пластинка: найти на Discogs по исполнителю и альбому</button>` : ''}
    </div>`);
    $('#pk-close')!.addEventListener('click', closePick);
    $('#pk-byname')?.addEventListener('click', () => showDiscogs('', []));
    $('#pk-create')?.addEventListener('click', () => sstore.set('new-id', code));
  }

  // остатки могли поменяться, пока накопитель лежал: обновим их из каталога
  async function refreshQty() {
    await cat.sync().catch(() => undefined);
    for (const it of items) { const r = it.free ? undefined : cat.get(it.id); if (r) it.qty = r.qty; }
    save();
  }

  $('#mel-add')!.addEventListener('click', () => addFree(UNTRACKED_ID));
  $('#cas-add')!.addEventListener('click', () => addFree(CASSETTE_ID));
  render();
  if (items.length) refreshQty().then(render);
  const stop = startScanner($('#cam')!, add);
  S.cleanup = () => stop();
}
