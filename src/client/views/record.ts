// Карточка пластинки: продажа, приход, списание, исправление количества, возврат, архив, Discogs, история с отменой.
// Редактирование и новая пластинка.
import { $, $$, bindChips, el, html, lstore, money, plural, raw, setHtml, sstore, toast, toDate, when } from '../lib/dom.js';
import { api, ApiError, newOpId } from '../lib/api.js';
import * as cat from '../lib/catalog.js';
import { confirmDialog, promptDialog } from '../lib/dialog.js';
import { KIND_RU, normCode, ownerOf } from '../../shared/codes.js';
import { bindDiscogsInForm, discogsInForm } from './discogs.js';
import { photoPair } from '../lib/photo.js';
import { GRADES, MEDIA_OPTS as MEDIA, bindSegmented, segmented, setSegmented, splitGrades } from '../state.js';
import { OWN, S, addToLabels, isCashier, isOwnerRole, boxKind, boxName, bindBoxRemind, bindBoxSelect, boxSelect, lastBox, readBox, rememberBox, cover, offlineNote, ownName, receiptLink, setTitle, srcChips, srcName, sticker, view } from '../state.js';

interface Mv {
  id: string; kind: keyof typeof KIND_RU; delta: number; qty_after: number; price: number | null; source: string | null;
  note: string; created_at: string; user_name: string | null; user_login: string | null; op_id: string; return_of: string | null;
  cancels: string | null; cancelled: boolean;
}
const rkey = (m: Mv) => (m.kind === 'return' ? m.return_of : ['sale', 'writeoff', 'receipt'].includes(m.kind) && !m.cancels ? m.op_id : null);

/** Выполнить действие: кнопка блокируется, ошибка — во всплывающем сообщении. */
export async function act<T>(fn: () => Promise<T>, okMsg?: string, btn?: HTMLButtonElement | null): Promise<T> {
  if (btn) btn.disabled = true;
  try {
    const r = await fn();
    if (okMsg) toast(okMsg);
    return r;
  } catch (e) {
    toast((e as Error).message, 'error');
    throw e;
  } finally { if (btn) btn.disabled = false; }
}

export async function viewRecord(rawId: string) {
  const id = normCode(rawId) || rawId;
  let r: any;
  try { r = await api('/records/' + encodeURIComponent(id)); }
  catch (e) {
    const local = cat.get(id);
    if (!(e instanceof ApiError) || e.status !== 0 || !local) throw e;
    r = { ...local, discogs: null, movements: null };
  }
  cat.put(r && r.movements ? { ...r, discogs: undefined, movements: undefined } : null);
  setTitle(r.id, 'catalog');
  const d = r.discogs;
  const photos: string[] = r.photos || [];
  const moves: Mv[] | null = r.movements;
  const offline = !moves;
  const staff = !isCashier();   // продавец: только «Продать», без прихода, правок, списаний и отмен
  const lastStock = (moves || []).filter(m => m.kind === 'stocktake').map(m => m.id).sort().pop() || '';
  const recent = (m: Mv) => staff && Date.now() - toDate(m.created_at).getTime() < 864e5 && !['import', 'stocktake'].includes(m.kind)
    && m.id > lastStock && !m.cancelled && !m.cancels;
  // сколько ещё можно вернуть: продано минус возвращённое (отмены уже учтены встречными записями)
  const sold = Math.max(0, (moves || []).reduce((a, m) => a + (m.kind === 'sale' || m.kind === 'return' ? -m.delta : 0), 0));
  const lastSale = (moves || []).find(m => m.kind === 'sale' && !m.cancels && !m.cancelled);
  const enc = encodeURIComponent(r.id);
  // только что создали: сразу следующая пластинка и печать
  let created: { id: string; lbl: boolean } | null = null;
  try { created = JSON.parse(sstore.get('created', '') || 'null'); } catch { created = null; }
  if (created && created.id !== r.id) created = null;
  sstore.set('created', '');   // показываем один раз
  setHtml(view(), html`<div class="stack">
    ${offline ? offlineNote() : ''}
    ${created ? html`<div class="panel stack created" id="created">
      <b>Пластинка ${r.id} добавлена${created.lbl ? ', этикетка в очереди печати' : ''}</b>
      <div class="row"><a class="btn primary grow" href="#/new" id="cr-more">Добавить ещё</a>${created.lbl ? html`<a class="btn" href="#/labels">Печать</a>` : ''}</div>
    </div>` : ''}
    <div class="card-head">
      ${cover(r, true)}
      <div class="stack" style="--gap:8px">
        <div><h1>${r.artist}</h1><div class="album-t">${r.album}</div></div>
        ${r.archived && r.moved_to ? html`<div class="warn small">Пластинка переведена в ${ownName(r.moved_to)}: теперь <a href="#/r/${encodeURIComponent(r.moved_to)}"><b>${r.moved_to}</b></a>. Старую наклейку ${r.id} замените новой.</div>`
          : r.archived ? html`<div class="warn small">В архиве: скрыта из каталога, поиска и сканера. Код ${r.id} больше никому не выдаётся.</div>` : ''}
        <div class="muted"><span class="code">${r.id}</span>, ${ownName(r.id)}${r.box ? ', ' + boxName(r.box) : ''}</div>
        <div>${sticker(r, true)}</div>
      </div>
    </div>

    <div class="panel stack">
      <div class="qty-line"><div><div class="muted small">В наличии</div><div class="qty-num">${r.qty}</div></div>
        <div class="grow muted small">${r.price != null ? `Цена ${money(r.price)}` : 'Цена не указана'}</div></div>
      <div class="actions" id="main-act">
        <button class="btn sale big" id="b-sale" ${r.qty && !offline ? '' : 'disabled'}>Продать</button>
        ${staff ? html`<button class="btn big" id="b-in" ${offline ? 'disabled' : ''}>Приход +1</button>` : ''}
      </div>
      <form id="sale-form" class="stack hidden">
        <div class="grid2">
          <label class="field"><span>Цена продажи, ₽</span><input class="input" name="price" inputmode="numeric" required pattern="\\d+" value="${r.price ?? ''}"></label>
          <label class="field"><span>Количество</span><input class="input" name="count" inputmode="numeric" pattern="\\d+" value="1"></label>
        </div>
        <div class="field"><span>Где продали</span>${srcChips('sale-src', lstore.get('basket-src', 'shop'))}</div>
        <label class="field"><span>Комментарий</span><input class="input" name="note" placeholder="Необязательно" maxlength="300"></label>
        <div class="row"><button class="btn sale grow" id="sale-go">Подтвердить продажу</button><button class="btn" type="button" id="sale-cancel">Отмена</button></div>
      </form>
      ${offline || !staff ? '' : html`<div class="actions wrap" id="more-act">
        <button class="btn ghost small" id="b-off" ${r.qty ? '' : 'disabled'}>Списать брак</button>
        <button class="btn ghost small" id="b-fix">Исправить количество</button>
        ${sold ? html`<button class="btn ghost small" id="b-ret">Возврат от покупателя</button>` : ''}
        ${r.archived ? html`<button class="btn ghost small" id="b-unarch">Вернуть из архива</button>` : r.qty ? '' : html`<button class="btn ghost small" id="b-arch">В архив</button>`}
      </div>`}
      <form id="ret-form" class="stack hidden">
        <p class="muted small" style="margin:0">Пластинка вернётся в остаток, сумма вычтется из выручки. Вернуть можно не больше проданного: ${sold} шт.</p>
        <div class="grid2">
          <label class="field"><span>Сумма возврата за шт., ₽</span><input class="input" name="price" inputmode="numeric" required pattern="\\d+" value="${lastSale ? lastSale.price ?? '' : ''}"></label>
          <label class="field"><span>Количество</span><input class="input" name="count" inputmode="numeric" pattern="\\d+" value="1"></label>
        </div>
        <label class="field"><span>Причина</span><input class="input" name="note" placeholder="Брак, не подошла, передумал…" maxlength="300"></label>
        <div class="row"><button class="btn primary grow" id="ret-go">Оформить возврат</button><button class="btn" type="button" id="ret-cancel">Отмена</button></div>
      </form>
    </div>

    <div class="panel">
      <dl class="kv">
        ${r.year ? html`<dt>Год</dt><dd>${r.year}</dd>` : ''}
        ${r.genre ? html`<dt>Жанр</dt><dd>${r.genre}</dd>` : ''}
        ${r.style ? html`<dt>Стиль</dt><dd>${r.style}</dd>` : ''}
        ${r.country ? html`<dt>Страна</dt><dd>${r.country}</dd>` : ''}
        ${r.condition ? html`<dt>Состояние</dt><dd>${r.condition}</dd>` : ''}
        ${staff && r.cost != null ? html`<dt>Закупка</dt><dd>${money(r.cost)}${r.price != null ? html`<span class="muted">, с продажи ${money(r.price - r.cost)}</span>` : ''}</dd>` : ''}
        <dt>Ящик</dt><dd>${r.box ? boxName(r.box) : '—'}${boxKind(r.box) === 'appraisal' ? html` <span class="small appr-note">· Оценка — на сайте не показывается</span>` : ''}</dd>
        ${r.label ? html`<dt>Лейбл</dt><dd>${r.label}</dd>` : ''}
        ${r.barcodes && r.barcodes.length ? html`<dt>Штрихкод</dt><dd>${r.barcodes.join(', ')}</dd>` : ''}
        ${r.notes ? html`<dt>Заметки</dt><dd>${r.notes}</dd>` : ''}
      </dl>
      ${staff ? html`<div class="row wrap" style="margin-top:14px">${offline ? '' : html`<a class="btn" href="#/r/${enc}/edit">Редактировать</a>`}
        <button class="btn" id="b-label">Этикетка</button>
        ${offline ? '' : html`<a class="btn" href="#/new" id="b-copy">Ещё одна в другом состоянии</a>`}
        ${offline || r.archived || !isOwnerRole() ? '' : html`<button class="btn" id="b-transfer">Перевести в ${OWN()[ownerOf(r.id) === 'KN' ? 'SD' : 'KN']}</button>`}</div>` : ''}
    </div>

    ${offline || r.archived || isCashier() ? '' : html`<div class="panel stack" id="ph">
      <div class="row"><h2 class="grow">Свои фото</h2><span class="muted small">${photos.length} из 3</span></div>
      <div class="ph-grid">${photos.map(n => html`<figure><img src="api/photo/${n}-t.jpg" alt="Фото пластинки" loading="lazy"><button type="button" data-ph-del="${n}" aria-label="Удалить фото">×</button></figure>`)}
        ${photos.length < 3 ? html`<button type="button" class="ph-add" id="ph-add">+ Фото</button>` : ''}</div>
      <input type="file" id="ph-file" accept="image/*" capture="environment" hidden>
      <p class="muted small" style="margin:0">Снимки именно этого экземпляра: конверт, диск, дефекты. На сайте показываются вместо обложки Discogs, если в настройках витрины включены «Свои фото».</p>
    </div>`}

    ${offline ? '' : d ? html`<div class="panel stack">
      <div class="row"><h2 class="grow">Discogs</h2><a class="btn ghost small" href="${d.uri}" target="_blank" rel="noopener">Открыть</a></div>
      <dl class="kv">
        ${d.labels.length ? html`<dt>Лейбл</dt><dd>${d.labels.map((l: any) => `${l.name}${l.catno && l.catno !== 'none' ? ', ' + l.catno : ''}`).join('; ')}</dd>` : ''}
        ${d.formats.length ? html`<dt>Формат</dt><dd>${d.formats.join('; ')}</dd>` : ''}
        ${d.released || d.year ? html`<dt>Издан</dt><dd>${d.released || d.year}${d.country ? ', ' + d.country : ''}</dd>` : ''}
        ${d.genres.length ? html`<dt>Жанр</dt><dd>${d.genres.join(', ')}</dd>` : ''}
        ${d.styles.length ? html`<dt>Стиль</dt><dd>${d.styles.join(', ')}</dd>` : ''}
        ${d.lowest_price != null ? html`<dt>На рынке</dt><dd>от $${d.lowest_price}, ${d.num_for_sale} в продаже <span class="muted small">(на ${new Date(d.fetched_at).toLocaleDateString('ru-RU')})</span></dd>` : ''}
      </dl>
      ${d.tracklist.length ? html`<details><summary>Треклист, ${d.tracklist.length} ${plural(d.tracklist.length, 'трек', 'трека', 'треков')}</summary>
        <ul class="tracks">${d.tracklist.map((t: any) => html`<li><span class="pos">${t.pos}</span><span>${t.title}</span><span class="dur">${t.dur}</span></li>`)}</ul></details>` : ''}
      <div class="row wrap staff-only">
        <button class="btn small" id="dg-refresh">Обновить данные</button>
        <a class="btn ghost small" href="#/r/${enc}/discogs">Другой релиз</a>
        <button class="btn ghost small danger" id="dg-unlink">Отвязать</button>
      </div>
    </div>` : !staff ? '' : html`<div class="panel row"><div class="grow"><h2>Discogs</h2><div class="muted small">Обложка, лейбл и треклист подтянутся после привязки.</div></div>
      <a class="btn primary" href="#/r/${enc}/discogs">Найти</a></div>`}

    ${offline ? '' : html`<div class="panel">
      <h2 style="margin-bottom:6px">История</h2>
      ${moves!.length ? html`<ul class="hist">${moves!.map(m => html`<li class="${m.cancelled ? 'cancelled' : ''}">
        <span class="delta ${m.delta < 0 ? 'minus' : 'plus'}">${m.delta > 0 ? '+' : ''}${m.delta}</span>
        <span class="grow">${m.cancels ? 'Отмена: ' + (KIND_RU[m.kind] || m.kind).toLowerCase() : KIND_RU[m.kind] || m.kind}${m.kind === 'sale' || m.kind === 'return' ? `, ${srcName(m.source)}${m.price != null ? ', ' + money(m.price) : ''}` : ''}${m.cancelled ? html` <span class="muted small">(отменена)</span>` : ''}<br><span class="muted small">остаток ${m.qty_after}${m.note ? ', ' + m.note : ''}</span></span>
        <span class="muted small" style="text-align:right">${when(m.created_at)}<br>${m.user_name || m.user_login || ''}${rkey(m) ? html`<br>${receiptLink(rkey(m))}` : ''}</span>
        ${recent(m) ? html`<button class="btn ghost small" data-undo="${m.id}" aria-label="Отменить операцию">Отменить</button>` : ''}
      </li>`)}</ul>` : html`<p class="muted">Движений пока не было.</p>`}
    </div>`}
  </div>`);

  const reload = () => viewRecord(r.id);
  const move = (body: Record<string, unknown>, opId: string, btn?: HTMLButtonElement | null, ok?: string) =>
    act(() => api(`/records/${enc}/move`, { body, opId }), ok, btn).then(async () => { await cat.sync().catch(() => undefined); reload(); });
  const toggle = (form: string, row: string, on: boolean) => { $(form)!.classList.toggle('hidden', !on); $(row)?.classList.toggle('hidden', on); };
  let saleOp = newOpId(), retOp = newOpId();
  $('#b-sale')!.addEventListener('click', () => { saleOp = newOpId(); toggle('#sale-form', '#main-act', true); ($('#sale-form [name=price]') as HTMLInputElement).focus(); });
  $('#sale-cancel')!.addEventListener('click', () => toggle('#sale-form', '#main-act', false));
  let saleSrc = lstore.get('basket-src', 'shop');
  bindChips('sale-src', v => { saleSrc = v; lstore.set('basket-src', v); });
  el<HTMLFormElement>('#sale-form').addEventListener('submit', e => {
    e.preventDefault();
    const f = new FormData(e.target as HTMLFormElement);
    move({ kind: 'sale', price: f.get('price'), count: f.get('count'), note: f.get('note'), source: saleSrc }, saleOp, $('#sale-go') as HTMLButtonElement, `Продажа записана: ${srcName(saleSrc)}`);
  });
  $('#b-label')?.addEventListener('click', () => { addToLabels([r.id]); location.hash = '#/labels'; });
  // свои фото: телефон уменьшает снимок сам, на сервер уходит меньше 1 МБ
  const phFile = $('#ph-file') as HTMLInputElement | null;
  $('#ph-add')?.addEventListener('click', () => phFile?.click());
  phFile?.addEventListener('change', async () => {
    const file = phFile.files?.[0];
    if (!file) return;
    const btn = $('#ph-add') as HTMLButtonElement;
    btn.textContent = 'Загружаю…';
    try {
      await act(async () => api(`/records/${encodeURIComponent(r.id)}/photos`, { body: await photoPair(file), opId: newOpId() }), 'Фото добавлено', btn);
      viewRecord(r.id);
    } catch { btn.textContent = '+ Фото'; phFile.value = ''; }
  });
  $$('[data-ph-del]').forEach(b => b.addEventListener('click', async () => {
    if (!(await confirmDialog('Удалить это фото?', { ok: 'Удалить', danger: true }))) return;
    await act(() => api(`/records/${encodeURIComponent(r.id)}/photos/delete`, { body: { name: b.dataset.phDel }, opId: newOpId() }), 'Фото удалено', b as HTMLButtonElement);
    viewRecord(r.id);
  }));
  $('#b-copy')?.addEventListener('click', () => sstore.set('new-copy', r.id));
  $('#b-transfer')?.addEventListener('click', async () => {
    const toName = OWN()[ownerOf(r.id) === 'KN' ? 'SD' : 'KN'];
    if (!(await confirmDialog(`Перевести ${r.id} в ${toName}? Пластинка получит новый код${r.qty ? ` (остаток ${r.qty} шт. переедет)` : ''}, новая этикетка встанет в очередь печати, старую наклейку замените.`, { ok: 'Перевести' }))) return;
    const res = await act(() => api<{ moved: { from: string; to: string }[]; records: cat.Rec[] }>('/transfer', { body: { ids: [r.id] }, opId: newOpId() }), undefined, $('#b-transfer') as HTMLButtonElement);
    res.records.forEach(x => cat.put(x));
    const to = res.moved[0].to;
    addToLabels([to]);
    toast(`${r.id} → ${to}. Этикетка в очереди печати`);
    location.hash = '#/r/' + encodeURIComponent(to);
  });
  if (offline) return;
  $('#b-ret')?.addEventListener('click', () => { retOp = newOpId(); toggle('#ret-form', '#more-act', true); });
  $('#ret-cancel')?.addEventListener('click', () => toggle('#ret-form', '#more-act', false));
  el<HTMLFormElement>('#ret-form').addEventListener('submit', e => {
    e.preventDefault();
    const f = new FormData(e.target as HTMLFormElement);
    move({ kind: 'return', price: f.get('price'), count: f.get('count'), note: f.get('note') }, retOp, $('#ret-go') as HTMLButtonElement, 'Возврат оформлен');
  });
  const archive = (on: boolean, btn: HTMLButtonElement) =>
    act(() => api(`/records/${enc}/archive`, { body: { archived: on } }), on ? 'Убрано в архив' : 'Пластинка снова в каталоге', btn)
      .then(x => { cat.put(x); reload(); });
  $('#b-arch')?.addEventListener('click', async e => {
    if (await confirmDialog('Убрать карточку в архив?', { note: 'Она исчезнет из каталога и сканера, история сохранится. Вернуть можно в любой момент.', ok: 'В архив' })) archive(true, e.target as HTMLButtonElement);
  });
  $('#b-unarch')?.addEventListener('click', e => archive(false, e.target as HTMLButtonElement));
  $('#b-in')?.addEventListener('click', e => move({ kind: 'receipt', count: 1 }, newOpId(), e.target as HTMLButtonElement, 'Приход записан'));
  $('#b-off')?.addEventListener('click', async e => {
    const note = await promptDialog('Списать один экземпляр. Причина?', { placeholder: 'Брак, потеря…', ok: 'Списать', danger: true });
    if (note !== null) move({ kind: 'writeoff', count: 1, note }, newOpId(), e.target as HTMLButtonElement, 'Списано');
  });
  $('#b-fix')?.addEventListener('click', async e => {
    const v = await promptDialog('Сколько экземпляров на самом деле?', { value: String(r.qty), inputmode: 'numeric', required: true, ok: 'Сохранить' });
    if (v !== null && v !== '') {
      if (!/^\d+$/.test(v)) { toast('Нужно целое число', 'error'); return; }
      move({ kind: 'adjust', setQty: Number(v), note: 'Исправлено вручную' }, newOpId(), e.target as HTMLButtonElement, 'Количество исправлено');
    }
  });
  $$('[data-undo]').forEach(b => b.addEventListener('click', async () => {
    if (!(await confirmDialog('Отменить эту операцию?', { note: 'Остаток вернётся как был. В истории останутся обе записи.', ok: 'Отменить операцию', cancel: 'Не отменять', danger: true }))) return;
    act(() => api(`/movements/${b.dataset.undo}/undo`, { body: {} }), 'Операция отменена', b as HTMLButtonElement)
      .then(async () => { await cat.sync().catch(() => undefined); reload(); });
  }));
  if (d) {
    $('#dg-refresh')?.addEventListener('click', e => {
      act(() => api(`/records/${enc}/discogs`, { body: { releaseId: d.id } }), 'Данные обновлены', e.target as HTMLButtonElement).then(x => { cat.put(x); reload(); });
    });
    $('#dg-unlink')?.addEventListener('click', async e => {
      if (await confirmDialog('Отвязать релиз Discogs?', { note: 'Обложка, лейбл и штрихкоды из Discogs удалятся из карточки.', ok: 'Отвязать', danger: true })) {
        act(() => api(`/records/${enc}/discogs`, { method: 'DELETE' }), 'Отвязано', e.target as HTMLButtonElement).then(x => { cat.put(x.record); reload(); });
      }
    });
  }
}

// ---------- редактирование и новая пластинка ----------
export async function viewEdit(rawId: string | null) {
  const id = rawId ? normCode(rawId) : null;
  const r: any = id ? await api('/records/' + encodeURIComponent(id)) : { artist: '', album: '', year: '', genre: '', style: '', country: '', condition: '', price: '', cost: '', box: '', notes: '', media: '', barcodes: [] };
  setTitle(id ? r.id : 'Новая пластинка', 'catalog');
  // код, который отсканировали, но его нет в базе, подставляем в форму
  const presetId = id ? '' : sstore.get('new-id', '');
  if (!id) { const bc = sstore.get('new-barcode', ''); if (bc) r.barcodes = [bc]; sstore.set('new-id', ''); sstore.set('new-barcode', ''); }
  // «Ещё одна в другом состоянии»: всё как в исходной карточке, кроме состояния, цены, количества и кода
  const copyOf = id ? '' : sstore.get('new-copy', '');
  let src: any = null;
  if (copyOf) {
    sstore.set('new-copy', '');
    src = cat.get(copyOf) || await api('/records/' + encodeURIComponent(copyOf)).catch(() => null);
    if (src) for (const k of ['artist', 'album', 'year', 'genre', 'style', 'country', 'media', 'box', 'barcodes']) r[k] = src[k] ?? r[k];
  }
  let series = presetId ? ownerOf(presetId) : lstore.get('series', 'KN');
  if (src) series = ownerOf(src.id);
  const opId = newOpId();
  const [g1, g2] = splitGrades(r.condition);
  // нестандартное состояние из старых данных («хорошее») не теряем, пока его не поменяли переключателями
  const odd = r.condition && !(GRADES.includes(g1) || !g1) ? r.condition : '';
  let media = String(r.media || ''), recG = GRADES.includes(g1) ? g1 : '', slvG = GRADES.includes(g2) ? g2 : '';
  const req = html`<span class="bad" aria-hidden="true"> *</span>`;
  const f = (name: string, label: string, attrs = '', mark = false) => html`<label class="field"><span>${label}${mark ? req : ''}</span><input class="input" name="${name}" value="${r[name] ?? ''}" ${raw(attrs)}></label>`;
  const priceField = html`<div class="grid2">${f('price', 'Цена, ₽', `inputmode="numeric" pattern="\\d+"${id ? '' : ' aria-required="true"'}`, !id)}${f('cost', 'Закупка, ₽', 'inputmode="numeric" pattern="\\d+" placeholder="Необязательно"')}</div>`;
  setHtml(view(), html`<form class="stack" id="edit" novalidate>
    <h1>${id ? 'Редактирование' : 'Новая пластинка'}</h1>
    ${f('artist', 'Исполнитель', 'maxlength="300" aria-required="true" autocomplete="off"', true)}
    ${f('album', 'Альбом', `maxlength="300" autocomplete="off"${id ? '' : ' aria-required="true"'}`, !id)}
    <div class="grid2">${f('year', 'Год', 'inputmode="numeric" pattern="\\d{4}" placeholder="Например, 1988"')}${f('country', 'Страна', 'placeholder="СССР, UK…" autocomplete="off"')}</div>
    ${id ? '' : src ? html`<input type="hidden" name="releaseId" value="${src.discogs_id || ''}"><div class="panel warn small">Новая карточка для пластинки ${src.id} в другом состоянии: получит свой код. В ${src.id} — ${src.condition || 'состояние не указано'}${src.price != null ? ', ' + money(src.price) : ''}.</div>` : discogsInForm()}
    ${segmented('ed-media', 'Формат', MEDIA, media, { Кассета: 'MC' })}
    ${segmented('ed-rec', id ? 'Пластинка' : 'Пластинка *', GRADES, recG)}
    ${segmented('ed-slv', id ? 'Конверт' : 'Конверт *', GRADES, slvG)}
    ${odd ? html`<p class="muted small hint">Сейчас записано: «${odd}». Выберите оценки — запись заменится.</p>` : ''}
    <input type="hidden" name="condition" value="${r.condition || ''}">
    <input type="hidden" name="media" value="${media}">
    <div class="grid2">${f('genre', 'Жанр')}${f('style', 'Стиль')}</div>
    <label class="field"><span>Штрихкод с конверта (EAN/UPC)</span><input class="input" name="barcodes" inputmode="numeric" value="${(r.barcodes || []).join(', ')}" placeholder="Подставится из Discogs; несколько — через запятую"></label>
    <label class="field"><span>Заметки</span><textarea class="input" name="notes" maxlength="2000">${r.notes}</textarea></label>
    ${id ? html`${priceField}<div class="box-pick">${boxSelect(r.box)}</div>` : html`<div class="field"><span>Чья пластинка</span><div class="mode" id="ed-ser" role="group" aria-label="Серия кода">
      ${Object.entries(OWN()).map(([k, v]) => html`<button type="button" data-v="${k}" aria-pressed="${k === series}">${v}, ${k}</button>`)}</div></div>
      <div class="grid2">
      <label class="field"><span>Код</span><input class="input" name="id" value="${presetId}" placeholder="Следующий ${series}" autocapitalize="characters" autocomplete="off"></label>
      <label class="field"><span>Количество</span><input class="input" name="qty" inputmode="numeric" pattern="\\d+" value="1"></label></div>
      <p class="muted small hint">Пустой код — программа выдаст следующий номер в выбранной серии.</p>
      <label class="switch"><span>Добавить в очередь печати этикеток</span><input type="checkbox" id="ed-lbl" ${lstore.get('new-lbl', true) ? 'checked' : ''}></label>
      ${priceField}
      <div class="box-pick remind">${boxSelect(src ? r.box : lastBox())}</div>`}
    ${id ? '' : html`<p class="muted small" style="margin:0"><span class="bad">*</span> — обязательно: исполнитель, альбом, состояние пластинки и конверта, цена.</p>`}
    <div class="row"><button class="btn primary grow big" id="ed-go">${id ? 'Сохранить' : 'Добавить'}</button><a class="btn big" href="${id ? '#/r/' + encodeURIComponent(id) : '#/'}">Отмена</a></div>
  </form>`);
  const form = el<HTMLFormElement>('#edit');
  const hid = (n: string) => form.querySelector<HTMLInputElement>(`input[type=hidden][name=${n}]`)!;
  const setCond = () => { hid('condition').value = recG || slvG ? `${recG}/${slvG}`.replace(/\/$/, '') : odd; };
  bindSegmented(form, 'ed-media', v => { media = v; hid('media').value = v; });
  bindSegmented(form, 'ed-rec', v => { recG = v; $('#ed-rec', form)!.classList.remove('invalid'); setCond(); });
  bindSegmented(form, 'ed-slv', v => { slvG = v; $('#ed-slv', form)!.classList.remove('invalid'); setCond(); });
  bindBoxSelect(form);
  bindBoxRemind(form);
  if (!id && !src) bindDiscogsInForm(form, { onMedia: v => { if (v) { media = v; hid('media').value = v; setSegmented(form, 'ed-media', v); } } });
  bindChips('ed-ser', v => { series = v as 'KN' | 'SD'; lstore.set('series', v); const i = $('#edit [name=id]') as HTMLInputElement | null; if (i) i.placeholder = 'Следующий ' + v; });
  $('#ed-lbl')?.addEventListener('change', e => lstore.set('new-lbl', (e.target as HTMLInputElement).checked));
  // обязательные поля: исполнитель всегда; при создании — ещё альбом и цена
  const need = id ? [['artist', 'Укажите исполнителя']] : [['artist', 'Укажите исполнителя'], ['album', 'Укажите альбом'], ['price', 'Укажите цену']];
  form.addEventListener('input', e => (e.target as HTMLElement).classList?.remove('invalid'));
  form.addEventListener('submit', async e => {
    e.preventDefault();
    for (const [n, msg] of need) {
      const i = form.querySelector<HTMLInputElement>(`[name=${n}]`)!;
      if (!i.value.trim()) { i.classList.add('invalid'); i.focus(); toast(msg, 'error'); return; }
    }
    if (!id && (!recG || !slvG)) {
      const seg = $(recG ? '#ed-slv' : '#ed-rec', form)!;
      seg.classList.add('invalid'); seg.scrollIntoView({ block: 'center', behavior: 'smooth' });
      toast(recG ? 'Выберите состояние конверта' : 'Выберите состояние пластинки', 'error'); return;
    }
    const pr = form.querySelector<HTMLInputElement>('[name=price]')!;
    if (pr.value.trim() && !/^\d[\d\s]*$/.test(pr.value.trim())) { pr.classList.add('invalid'); pr.focus(); toast('Цена — целое число рублей, например 1500', 'error'); return; }
    const co = form.querySelector<HTMLInputElement>('[name=cost]')!;
    if (co.value.trim() && !/^\d[\d\s]*$/.test(co.value.trim())) { co.classList.add('invalid'); co.focus(); toast('Закупка — целое число рублей, например 300', 'error'); return; }
    const fd = new FormData(form);
    const body: Record<string, unknown> = Object.fromEntries(fd);
    body.box = readBox(fd); delete body.box_new;
    if (!body.releaseId) delete body.releaseId;
    if (!id) { body.series = series; rememberBox(String(body.box)); }
    const res = await act(() => (id ? api('/records/' + encodeURIComponent(id), { method: 'PATCH', body, opId }) : api('/records', { body, opId })),
      id ? 'Сохранено' : 'Пластинка добавлена', $('#ed-go') as HTMLButtonElement);
    cat.put(res);
    if (!id) {
      const lbl = ($('#ed-lbl') as HTMLInputElement | null)?.checked ?? false;
      if (lbl) addToLabels([res.id]);
      sstore.set('created', JSON.stringify({ id: res.id, lbl }));
    }
    location.hash = '#/r/' + encodeURIComponent(res.id);
  });
}
export { S };
