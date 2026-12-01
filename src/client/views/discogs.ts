// Discogs: выбор релиза для пластинки и очередь привязки всего каталога.
import { $, $$, beep, digits, html, lstore, plural, setHtml, sstore, spinner, toast, type Raw } from '../lib/dom.js';
import { api, newOpId } from '../lib/api.js';
import * as cat from '../lib/catalog.js';
import { codeInput, startScanner } from '../lib/scanner.js';
import { catalogStats, nextUnlinked } from '../../shared/catalog.js';
import { looksLikeBarcode, normCode } from '../../shared/codes.js';
import { S, boxName, cover, ownName, setTitle, view } from '../state.js';
import { act } from './record.js';

export function candidates(list: any[], onPick: (id: number) => void, year?: number | null) {
  if (!list.length) return html`<p class="muted">На Discogs ничего не нашлось. Уточните запрос: например, только название альбома или каталожный номер с конверта.</p>`;
  setTimeout(() => $$('.cand').forEach(b => b.addEventListener('click', () => { $$<HTMLButtonElement>('.cand').forEach(x => (x.disabled = true)); onPick(Number(b.dataset.id)); })));
  return html`<div class="candidates">${list.map(c => html`<button class="cand${year && c.year === year ? ' match' : ''}" data-id="${c.id}">
    ${c.thumb ? html`<img src="${c.thumb}" alt="" loading="lazy" referrerpolicy="no-referrer">` : html`<div class="noimg"></div>`}
    <div class="ct"><b>${c.title}</b>${[c.year, c.country].filter(Boolean).join(', ')}<br><span class="muted">${c.label}${c.catno ? ', ' + c.catno : ''}</span><br><span class="muted small">${c.format}</span></div>
  </button>`)}</div>`;
}
const noToken = () => html`<div class="empty-state"><h2>Discogs не подключён</h2><p>На сервере не задан токен. Создайте его на discogs.com в разделе Settings → Developers и пропишите DISCOGS_TOKEN в файле kanavka.env, затем выполните ./kanavka.sh deploy.</p></div>`;
const enableCands = () => $$<HTMLButtonElement>('.cand').forEach(x => (x.disabled = false));

/** Форма поиска на Discogs: исполнитель и альбом отдельно (точнее), штрихкод — по желанию. */
export function searchForm(artist = '', album = ''): Raw {
  return html`<form class="stack dq" id="dq" style="--gap:8px">
    <div class="grid2">
      <label class="field"><span>Исполнитель</span><input class="input" name="artist" value="${artist}" autocomplete="off" placeholder="Например, Кино"></label>
      <label class="field"><span>Альбом</span><input class="input" name="album" value="${album}" autocomplete="off" placeholder="Например, Группа крови"></label>
    </div>
    <div class="row"><input class="input grow" name="code" autocomplete="off" autocapitalize="characters" placeholder="Или штрихкод / каталожный номер" aria-label="Штрихкод или каталожный номер"><button class="btn primary">Искать</button></div>
  </form>`;
}
export interface DiscogsQuery { artist: string; album: string; code: string }
export function readSearch(f: HTMLFormElement): DiscogsQuery {
  const d = new FormData(f);
  return { artist: String(d.get('artist') || '').trim(), album: String(d.get('album') || '').trim(), code: String(d.get('code') || '').trim() };
}
/** Найти: по штрихкоду, если он введён, иначе по исполнителю и альбому. */
export async function runSearch(q: DiscogsQuery): Promise<{ list: any[]; barcode: string }> {
  if (q.code && looksLikeBarcode(q.code)) { const bc = digits(q.code); return { list: await api('/discogs/barcode/' + bc), barcode: bc }; }
  if (q.code && !q.artist && !q.album) return { list: await api('/discogs/search?' + new URLSearchParams({ catno: q.code })), barcode: '' };   // каталожный номер (варианты написания — на сервере)
  if (!q.artist && !q.album) throw new Error('Впишите исполнителя или альбом');
  return { list: await api('/discogs/search?' + new URLSearchParams({ artist: q.artist, album: q.album })), barcode: '' };
}

async function link(recordId: string, releaseId: number, barcode = '') {
  const r = await act(() => api(`/records/${encodeURIComponent(recordId)}/discogs`, { body: { releaseId, barcode }, opId: newOpId() }), 'Релиз привязан');
  cat.put(r);
  return r;
}

export async function viewDiscogsPick(rawId: string) {
  const r = await api<any>('/records/' + encodeURIComponent(normCode(rawId) || rawId));
  setTitle(r.id, 'catalog');
  if (!S.me?.discogs) { setHtml(view(), noToken()); return; }
  let lastBarcode = '';
  setHtml(view(), html`<div class="stack">
    <div class="result">${cover(r)}<div class="grow"><b>${r.artist}</b><div>${r.album}</div><div class="muted small">${[r.year, r.country, r.id].filter(Boolean).join(', ')}</div></div></div>
    ${searchForm(r.artist, r.album)}
    <p class="muted small">Выберите своё издание: смотрите на год, страну и лейбл. Синей рамкой отмечены совпадения по году. Штрихкод с конверта находит издание точнее всего; без него ищите по исполнителю и альбому, можно по одному из полей.</p>
    <div id="cands">${spinner()}</div>
  </div>`);
  const pick = async (rel: number) => {
    try { await link(r.id, rel, lastBarcode); location.hash = '#/r/' + encodeURIComponent(r.id); } catch { enableCands(); }
  };
  const show = async (q?: DiscogsQuery) => {
    setHtml($('#cands'), spinner());
    try {
      const res = q ? await runSearch(q) : { list: await api('/discogs/search?' + new URLSearchParams({ recordId: r.id })), barcode: '' };
      lastBarcode = res.barcode;
      setHtml($('#cands'), candidates(res.list, pick, r.year));
    } catch (e) { setHtml($('#cands'), html`<p class="bad">${(e as Error).message}</p>`); }
  };
  $('#dq')!.addEventListener('submit', e => { e.preventDefault(); show(readSearch(e.target as HTMLFormElement)); });
  show();
}

// Привязка имеющегося ассортимента. Удобнее всего сканером: наклейка KN/SD выбирает пластинку,
// штрихкод на конверте сразу находит издание. Без сканера — по очереди, поиском по названию.
export async function viewDiscogsQueue() {
  setTitle('Discogs', 'more');
  if (!S.me?.discogs) { setHtml(view(), noToken()); return; }
  let cur: cat.Rec | null = null, fromQueue = true, lastBarcode = '';
  setHtml(view(), html`<div class="stack">
    <div class="row"><h1 class="grow">Привязка Discogs</h1><span class="muted small" id="dq-prog"></span></div>
    <div class="progress"><div id="dq-bar" style="width:0"></div></div>
    <div class="scanner compact" id="cam"></div>
    ${codeInput(code => handle(code), 'Наклейка KN/SD или штрихкод конверта', 'Найти')}
    <p class="muted small" style="margin-top:8px">Сканируйте наклейку пластинки, потом штрихкод на её конверте: Discogs найдёт издание, останется нажать на него. Без сканера идите по очереди ниже.</p>
    <div id="cur"></div>
    <div id="cands"></div>
  </div>`);
  const progress = () => {
    const s = catalogStats(cat.all());
    const p = $('#dq-prog'); if (!p) return;
    p.textContent = `${s.linked} из ${s.titles}`;
    ($('#dq-bar') as HTMLElement).style.width = (s.linked / Math.max(1, s.titles)) * 100 + '%';
  };
  function nextFromQueue() {
    const skip = sstore.get<string[]>('dg-skip', []);
    const q = nextUnlinked(cat.all(), skip);
    if (!$('#cur')) return;
    if (!q.next) {
      cur = null;
      setHtml($('#cands'), '');
      setHtml($('#cur'), html`<div class="empty-state"><h2>${q.left ? 'Пропущенные остались' : 'Всё привязано'}</h2>
        <p>${q.left ? `Без Discogs ещё ${q.left} ${plural(q.left, 'позиция', 'позиции', 'позиций')}, вы их пропустили.` : 'У каждой пластинки есть релиз Discogs.'}</p>
        ${q.left ? html`<button class="btn primary" id="reset">Пройти пропущенные заново</button>` : ''}</div>`);
      $('#reset')?.addEventListener('click', () => { sstore.set('dg-skip', []); nextFromQueue(); });
      return;
    }
    setCur(q.next, true);
  }
  function setCur(r: cat.Rec, queue: boolean) {
    cur = r; fromQueue = queue; lastBarcode = '';
    setHtml($('#cur'), html`<div class="stack" style="--gap:10px">
      <div class="panel result">${cover(r)}<div class="grow"><b>${r.artist}</b><div>${r.album}</div>
        <div class="muted small">${[r.year, r.country, r.box && boxName(r.box), r.id, ownName(r.id)].filter(Boolean).join(', ')}</div>
        ${r.discogs_id ? html`<div class="small good">Уже привязана. Выберите релиз, если нужен другой.</div>` : ''}</div>
        ${queue ? html`<button class="btn" id="skip">Пропустить</button>` : ''}</div>
      ${searchForm(r.artist, r.album)}
    </div>`);
    $('#skip')?.addEventListener('click', () => { const sk = sstore.get<string[]>('dg-skip', []); sk.push(r.id); sstore.set('dg-skip', sk); nextFromQueue(); });
    $('#dq')!.addEventListener('submit', e => {
      e.preventDefault();
      const q = readSearch(e.target as HTMLFormElement);
      if (q.code && looksLikeBarcode(q.code)) byBarcode(q.code); else search(q);
    });
    search();
  }
  async function search(q?: DiscogsQuery) {
    if (!cur) return;
    setHtml($('#cands'), spinner());
    try { setHtml($('#cands'), candidates(q ? (await runSearch(q)).list : await api('/discogs/search?' + new URLSearchParams({ recordId: cur.id })), pick, cur.year)); }
    catch (e) { setHtml($('#cands'), html`<p class="bad">${(e as Error).message}</p>`); }
  }
  async function byBarcode(code: string) {
    if (!cur) return;
    lastBarcode = digits(code);
    setHtml($('#cands'), spinner());
    try {
      const list = await api<any[]>('/discogs/barcode/' + lastBarcode);
      setHtml($('#cands'), html`<p class="muted small" style="margin:0 0 8px">По штрихкоду ${lastBarcode}${list.length ? '' : ' на Discogs ничего нет — попробуйте поиск по названию'}:</p>${candidates(list, pick, cur.year)}`);
    } catch (e) { setHtml($('#cands'), html`<p class="bad">${(e as Error).message}</p>`); }
  }
  async function pick(rel: number) {
    const r = cur!;
    try { await link(r.id, rel, lastBarcode); } catch { enableCands(); return; }
    progress();
    if (fromQueue) return nextFromQueue();
    cur = null;
    setHtml($('#cands'), '');
    setHtml($('#cur'), html`<div class="panel stack"><b class="good">Привязано: ${r.artist}, ${r.album}</b>
      <span class="muted small">Сканируйте следующую наклейку или продолжите по очереди.</span>
      <button class="btn" id="to-queue">Продолжить по очереди</button></div>`);
    $('#to-queue')!.addEventListener('click', nextFromQueue);
  }
  async function handle(code: string) {
    if (looksLikeBarcode(code)) {
      if (!cur) { beep(false); toast('Сначала отсканируйте наклейку пластинки', 'error'); return; }
      beep(true);
      return byBarcode(code);
    }
    const r = cat.get(normCode(code));
    if (!r) { beep(false); toast(`Код ${normCode(code) || code} не найден`, 'error'); return; }
    beep(true);
    setCur(r, false);
  }
  const stop = startScanner($('#cam')!, handle);
  S.cleanup = () => stop();
  progress();
  nextFromQueue();
}

const usd = (v: number) => '$' + (Math.round(v * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: v % 1 ? 2 : 0 });
/** Поиск по каталожному номеру на Мешке — ориентир цены на советские пластинки. */
export const meshokUrl = (q: string) => 'https://meshok.net/listing?search=' + encodeURIComponent(q.trim());

/** Новая пластинка: поиск на Discogs по исполнителю и альбому прямо в форме; год и страна из формы
 *  поднимают подходящие издания наверх. Выбранный релиз заполняет год, страну, жанр, стиль, формат и штрихкод;
 *  при сохранении к карточке привязываются релиз, обложка и лейбл. Поиск запускается сам, когда вы перестали печатать.
 *  Выключатель «Брать информацию с Discogs» запоминается на телефоне. */
export function discogsInForm(): Raw {
  if (!S.me?.discogs) return html`<input type="hidden" name="releaseId" value="">`;
  const on = lstore.get('nd-on', true);
  return html`<input type="hidden" name="releaseId" value=""><div class="panel stack nd" id="nd">
    <label class="switch"><b>Брать информацию с Discogs</b><input type="checkbox" id="nd-on" ${on ? 'checked' : ''}></label>
    <div class="stack ${on ? '' : 'hidden'}" id="nd-body">
      <div class="row"><p class="muted small grow" id="nd-hint" style="margin:0">Издания появятся сами по исполнителю и альбому. Год и страна выше поднимают подходящие наверх.</p><button type="button" class="btn small" id="nd-go">Найти</button></div>
      <input class="input" id="nd-cat" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="Или каталожный номер: С60—12345-6" aria-label="Каталожный номер">
      <div id="nd-linked"></div>
      <div id="nd-res"></div>
    </div>
  </div>`;
}

export function bindDiscogsInForm(form: HTMLFormElement, o: { onMedia?: (v: string) => void } = {}) {
  const box = $('#nd', form);
  if (!box) return;
  const inp = (n: string) => form.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name=${n}]`);
  const rid = inp('releaseId') as HTMLInputElement;
  const onSw = $('#nd-on', form) as HTMLInputElement;
  let lastQ = '', seq = 0, timer = 0;

  async function search(force = false) {
    if (!onSw.checked) return;
    const artist = inp('artist')!.value.trim(), album = inp('album')!.value.trim();
    const year = Number(inp('year')?.value) || 0;
    const country = inp('country')?.value.trim() || '';
    const catno = ($('#nd-cat', form) as HTMLInputElement | null)?.value.trim() || '';
    const qKey = `${artist}|${album}|${year}|${country}|${catno}`;
    if (!artist && !album && !catno) { if (force) toast('Впишите исполнителя, альбом или каталожный номер', 'error'); return; }
    if (!force && (qKey === lastQ || rid.value)) return;
    lastQ = qKey;
    const my = ++seq;
    setHtml($('#nd-res', form), spinner());
    try {
      // каталожный номер точнее всего — по нему, иначе по исполнителю и альбому
      const p = catno ? new URLSearchParams({ catno }) : new URLSearchParams({ artist, album });
      if (!catno && year) p.set('year', String(year));
      if (!catno && country) p.set('country', country);
      const list = await api<any[]>('/discogs/search?' + p);
      if (my !== seq) return;
      setHtml($('#nd-res', form), candidates(list, pick, year || null));
    } catch (e) {
      if (my !== seq) return;
      setHtml($('#nd-res', form), html`<p class="bad small">${(e as Error).message}</p>`);
    }
  }

  async function pick(id: number) {
    try {
      const rel = await api<any>('/discogs/release/' + id);
      const set = (n: string, v: unknown) => { const i = inp(n); if (i && v != null && v !== '') i.value = String(v); };
      set('artist', rel.artist); set('album', rel.album); set('year', rel.year); set('genre', rel.genre); set('style', rel.style); set('country', rel.country);
      o.onMedia?.(rel.media || '');
      const bc = inp('barcodes');
      if (bc) {
        const have = bc.value.split(/[,\s]+/).filter(Boolean);
        for (const b of rel.barcodes || []) { const d = digits(b); if (looksLikeBarcode(d) && !have.includes(d)) have.push(d); }
        bc.value = have.join(', ');
      }
      rid.value = String(rel.id);
      seq++;
      setHtml($('#nd-res', form), '');
      // ориентир цены: Discogs и Мешок (по номеру, который набрали, иначе — по номеру издания)
      const typed = ($('#nd-cat', form) as HTMLInputElement | null)?.value.trim() || '';
      const mq = typed || (rel.catno && String(rel.catno).toLowerCase() !== 'none' ? String(rel.catno) : '');
      const demand = [rel.have != null ? `в коллекциях ${rel.have}` : '', rel.want != null ? `хотят ${rel.want}` : ''].filter(Boolean).join(', ');
      setHtml($('#nd-linked', form), html`<div class="result">
        ${rel.thumb ? html`<div class="cover"><img src="${rel.thumb}" alt="" referrerpolicy="no-referrer"></div>` : html`<div class="cover empty" aria-hidden="true"></div>`}
        <div class="grow"><b>${rel.artist} — ${rel.album}</b>
          <div class="muted small">${[rel.year, rel.country, rel.label, rel.catno].filter(Boolean).join(', ')}</div>
          <div class="muted small">${rel.formats}</div>
          <div class="nd-price small" id="nd-price">${rel.lowest_price != null ? html`Discogs: от <b>${usd(rel.lowest_price)}</b>${rel.num_for_sale ? `, ${rel.num_for_sale} в продаже` : ''}` : 'На Discogs сейчас не продают'}${demand ? html`<span class="muted"> · ${demand}</span>` : ''}</div>
          <div class="row wrap small" style="margin-top:6px">${rel.uri ? html`<a href="${rel.uri}" target="_blank" rel="noopener">Открыть на Discogs</a>` : ''}${mq ? html`<a href="${meshokUrl(mq)}" target="_blank" rel="noopener">Цены на Мешке</a>` : ''}<button type="button" class="btn small ghost" id="nd-unlink">Выбрать другое</button></div>
        </div></div>`);
      $('#nd-hint', form)?.classList.add('hidden');
      $('#nd-unlink', form)!.addEventListener('click', () => {
        rid.value = ''; lastQ = '';
        setHtml($('#nd-linked', form), '');
        $('#nd-hint', form)?.classList.remove('hidden');
        search(true);
      });
      toast('Данные подставлены из Discogs');
    } catch (e) { toast((e as Error).message, 'error'); enableCands(); }
  }

  onSw.addEventListener('change', () => {
    lstore.set('nd-on', onSw.checked);
    $('#nd-body', form)!.classList.toggle('hidden', !onSw.checked);
    if (!onSw.checked) { rid.value = ''; seq++; setHtml($('#nd-linked', form), ''); setHtml($('#nd-res', form), ''); lastQ = ''; }
    else search(false);
  });
  $('#nd-go', form)!.addEventListener('click', () => { rid.value = ''; setHtml($('#nd-linked', form), ''); search(true); });
  $('#nd-cat', form)?.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); rid.value = ''; setHtml($('#nd-linked', form), ''); search(true); } });
  // поиск сам, когда перестали печатать (не чаще раза в секунду: у Discogs ограничение на число запросов)
  for (const n of ['artist', 'album', 'year', 'country']) inp(n)?.addEventListener('input', () => {
    clearTimeout(timer);
    const len = inp('artist')!.value.trim().length + inp('album')!.value.trim().length;
    if (len >= 3 && !rid.value) timer = window.setTimeout(() => search(false), 1100);
  });
}
