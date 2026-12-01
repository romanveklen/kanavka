// «Заказы»: заказы с сайта. Список (открытые сверху), карточка заказа: покупатель, доставка, пластинки с ящиками,
// «Выдать» — продажа всех строк одним чеком (место продажи «Сайт»), «Отменить» — бронь снимается.
import { $, $$, html, money, plural, setHtml, when } from '../lib/dom.js';
import { api, newOpId } from '../lib/api.js';
import * as cat from '../lib/catalog.js';
import { confirmDialog, promptDialog } from '../lib/dialog.js';
import { S, boxName, cover, isCashier, receiptLink, setTitle, view } from '../state.js';
import { OWNERS } from '../../shared/codes.js';
import { act } from './record.js';

interface Item { id: string; artist: string; album: string; media: string; condition: string; price: number; qty: number; thumb: string | null; full?: number; cert?: boolean; code?: string }
export interface StaffOrder {
  id: string; number: number; status: 'new' | 'expired' | 'paid' | 'done' | 'cancelled'; status_name: string; created_at: string; hold_ms: number;
  name: string; phone: string; phone_fmt: string; contact: string; contact_name: string; delivery: string; delivery_name: string; address: string; comment: string;
  email?: string; goods?: number; discount_pct?: number; saved?: number; delivery_cost?: number; delivery_note?: string; parts?: Record<string, number>;
  claimed_at?: string | null; paid_by?: string | null; track?: string;
  items: Item[]; total: number; pay_mode: string; paid_at: string | null; done_at: string | null; done_by: string | null; receipt: string | null; cancel_reason: string; cancelled_by: string | null;
}
interface List { orders: StaffOrder[]; reserved: Record<string, number>; open: number }

let last: List | null = null;
/** Заказы с сайта: значок на вкладке и список забронированных пластинок (для сканера). */
export async function loadOrders(): Promise<List | null> {
  try { last = await api<List>('/orders', { retry: false }); }
  catch { return last; }
  const b = document.getElementById('orders-badge');
  if (b) { b.textContent = String(last.open); b.classList.toggle('hidden', !last.open); }
  return last;
}
export const reservedFor = (id: string) => last?.reserved[id] || 0;
cat.onOrders(() => { loadOrders().then(() => { if (location.hash.startsWith('#/orders')) refresh?.(); }); });
let refresh: (() => void) | null = null;

const st = (o: StaffOrder) => html`<span class="ord-st ${o.status}${o.status === 'new' && o.claimed_at ? ' claimed' : ''}">${o.status_name}</span>`;
const OWNER_NAME: Record<string, string> = OWNERS;
const countText = (o: StaffOrder) => {
  const n = o.items.filter(x => !x.cert).reduce((a, x) => a + x.qty, 0), c = o.items.filter(x => x.cert).length;
  return [n ? `${n} ${plural(n, 'пластинка', 'пластинки', 'пластинок')}` : '', c ? `${c} ${plural(c, 'сертификат', 'сертификата', 'сертификатов')}` : ''].filter(Boolean).join(', ');
};
const open = (o: StaffOrder) => o.status === 'new' || o.status === 'paid';

export async function viewOrders() {
  setTitle('Заказы', 'orders');
  refresh = () => { if (location.hash === '#/orders') viewOrders(); };
  const list = await loadOrders();
  if (!list) throw new Error('Не получилось загрузить заказы');
  const showAll = sessionStorage.getItem('orders-all') === '1';
  const shown = list.orders.filter(o => showAll || open(o) || Date.now() - Date.parse(o.created_at) < 3 * 864e5);
  setHtml(view(), html`<div class="stack">
    <div class="row"><h1 class="grow">Заказы с сайта</h1></div>
    <div class="chips" id="ord-f"><button class="chip" data-v="0" aria-pressed="${!showAll}">Текущие</button><button class="chip" data-v="1" aria-pressed="${showAll}">Все за 90 дней</button></div>
    ${shown.length ? html`<div class="panel flush"><ul class="list ord-list">${shown.map(o => html`<li><a class="item" href="#/orders/${o.id}">
      <div class="t"><div class="artist">№${o.number} · ${o.name}</div>
        <div class="album">${countText(o)} · ${money(o.total)}</div>
        <div class="meta">${o.delivery_name} · ${when(o.created_at)}</div></div>
      ${st(o)}</a></li>`)}</ul></div>`
      : html`<div class="empty-state"><h2>Заказов нет</h2><p>Когда покупатель оформит заказ на сайте, он появится здесь, а бот пришлёт сообщение в MAX.</p></div>`}
  </div>`);
  $$('#ord-f [data-v]').forEach(b => b.addEventListener('click', () => { sessionStorage.setItem('orders-all', b.dataset.v!); viewOrders(); }));
}

export async function viewOrder(id: string) {
  setTitle('Заказ', 'orders');
  const o = await api<StaffOrder>('/orders/' + encodeURIComponent(id));
  refresh = () => { if (location.hash === '#/orders/' + id) viewOrder(id); };
  setTitle('№' + o.number, 'orders');
  const phone = '+' + o.phone;
  const msgLinks = [
    html`<a class="btn small" href="tel:${phone}">Позвонить</a>`,
    o.contact === 'whatsapp' ? html`<a class="btn small" href="https://wa.me/${o.phone}" target="_blank" rel="noopener">WhatsApp</a>` : '',
    o.contact === 'telegram' ? html`<a class="btn small" href="https://t.me/${phone}" target="_blank" rel="noopener">Telegram</a>` : '',
  ];
  const unpaid = o.status === 'new' || o.status === 'expired';
  const qr = o.pay_mode === 'qr', ship = o.delivery !== 'pickup' && o.delivery !== 'digital';
  const hasCert = o.items.some(x => x.cert), onlyCert = o.items.every(x => x.cert);
  const parts = Object.entries(o.parts || {}).filter(([, v]) => v > 0);
  const until = when(new Date(o.hold_ms).toISOString());
  setHtml(view(), html`<div class="stack">
    <div><div class="row"><h1 class="grow">Заказ №${o.number}</h1>${st(o)}</div>
      <div class="muted small">${when(o.created_at)}${o.paid_at ? `, оплачен ${when(o.paid_at)}${o.pay_mode === 'fake' ? ' (тестовая оплата)' : o.paid_by ? ` — подтвердил ${o.paid_by}` : ''}` : ''}${o.done_at && !onlyCert ? `, ${ship ? 'отправлен' : 'выдан'} ${when(o.done_at)}, ${o.done_by}` : ''}${o.status === 'cancelled' ? `, отменил ${o.cancelled_by || '—'}${o.cancel_reason ? ': ' + o.cancel_reason : ''}` : ''}</div></div>
    <div class="panel stack">
      <div><b>${o.name}</b>, <a href="tel:${phone}">${o.phone_fmt}</a>${o.contact !== 'phone' ? html`<br><span class="muted small">Лучше писать в ${o.contact_name}</span>` : ''}${o.email ? html`<br><a href="mailto:${o.email}">${o.email}</a>` : ''}</div>
      <div class="row wrap">${msgLinks}</div>
      <div><span class="muted small">Получение</span><br><b>${o.delivery_name}</b>${o.address ? html`<br>${o.address} <button class="btn ghost small" id="cp-addr" type="button">Скопировать</button>` : ''}${o.track ? html`<br><span class="muted small">Трек-номер:</span> ${o.track}` : ''}</div>
      ${o.comment ? html`<div><span class="muted small">Комментарий</span><br>${o.comment}</div>` : ''}
    </div>
    <div class="panel flush"><ul class="list ord-items">${o.items.map(x => {
      if (x.cert) return html`<li><div class="item"><div class="cover mel" aria-hidden="true">₽</div>
        <div class="t"><div class="artist">${x.artist}</div><div class="album">${x.album}</div>${x.code ? html`<div class="meta">Код: <b>${x.code}</b></div>` : html`<div class="meta">Код появится после «Оплата получена»</div>`}</div>
        <b>${money(x.price * x.qty)}</b></div></li>`;
      const r = cat.get(x.id);
      return html`<li><a class="item" href="#/r/${encodeURIComponent(x.id)}">${cover({ ...x, cover: x.thumb })}
        <div class="t"><div class="artist">${x.artist}</div><div class="album">${x.album}</div>
          <div class="meta">${x.id}${r?.box ? ', ' + boxName(r.box) : ''}${x.condition ? ', ' + x.condition : ''}${x.qty > 1 ? `, ${x.qty} шт.` : ''}</div></div>
        <b>${money(x.price * x.qty)}${x.full ? html`<br><s class="muted small">${money(x.full * x.qty)}</s>` : ''}</b></a></li>`;
    })}</ul>
      <div class="ord-sum" id="o-sum">
        ${o.discount_pct ? html`<div class="row small"><span class="grow">Скидка за самовывоз ${o.discount_pct}%</span><span>−${money(o.saved || 0)}</span></div>` : ''}
        ${o.delivery_cost ? html`<div class="row small"><span class="grow">Доставка</span><span>${money(o.delivery_cost)}</span></div>` : o.delivery_note ? html`<div class="row small muted"><span class="grow">${o.delivery_note}</span></div>` : ''}
        <div class="row"><span class="grow">Итого${o.pay_mode === 'fake' && o.delivery !== 'pickup' ? ' (доставка отдельно)' : ''}</span><b>${money(o.total)}</b></div>
        ${qr && parts.length > 1 ? html`<div class="row small muted"><span class="grow">Платежи</span><span>${parts.map(([k, v]) => `${OWNER_NAME[k] || k} ${money(v)}`).join(' · ')}</span></div>` : ''}
      </div></div>
    ${open(o) || o.status === 'expired' ? html`<div class="ord-actions">
      ${unpaid ? html`<p class="${o.pay_mode === 'fake' || o.status === 'expired' || o.claimed_at ? 'warn' : 'muted'} small" style="margin:0" id="o-note">${o.pay_mode === 'fake'
        ? html`${o.status === 'expired' ? 'Покупатель не оплатил за 30 минут, бронь снята.' : 'Ждёт оплаты на сайте.'} Если выдаёте — примите оплату в магазине.`
        : qr ? html`${o.status === 'expired' ? 'Срок оплаты прошёл, бронь снята.' : o.claimed_at ? `Покупатель нажал «Я оплатил» ${when(o.claimed_at)}.` : `Ждёт оплаты по QR до ${until}.`} Проверьте поступление в банке${parts.length ? ` (${parts.map(([k, v]) => `${OWNER_NAME[k] || k} — ${money(v)}`).join(', ')})` : ''} и нажмите «Оплата получена».`
        : html`${o.status === 'expired' ? 'Срок брони прошёл, пластинки снова видны на сайте.' : `Отложено до ${until}.`} Оплата — в магазине при выдаче.`}</p>` : ''}
      ${unpaid && qr && !isCashier() ? html`<button class="btn primary big block" id="o-paid">Оплата получена · ${money(o.total)}</button>` : ''}
      ${onlyCert || (unpaid && (qr && (ship || hasCert))) ? '' : html`
        ${ship ? html`<input class="input" id="o-track" maxlength="80" autocomplete="off" placeholder="Трек-номер отправления, если есть" aria-label="Трек-номер">` : ''}
        <button class="btn sale big block" id="o-done">${ship ? 'Отправлен' : 'Выдать'} и записать продажу · ${money(o.total)}</button>`}
      ${isCashier() ? '' : html`<button class="btn block ghost danger" id="o-cancel">Отменить заказ</button>`}
    </div>` : ''}
    ${o.receipt ? html`<p class="muted small">Продажа записана: ${receiptLink(o.receipt)}</p>` : ''}
  </div>`);
  $('#cp-addr')?.addEventListener('click', () => navigator.clipboard?.writeText(o.address).then(() => undefined, () => undefined));
  const doneOp = newOpId(), cancelOp = newOpId(), paidOp = newOpId();
  $('#o-paid')?.addEventListener('click', async e => {
    if (!(await confirmDialog(`Деньги по заказу №${o.number} пришли?`, { note: `Проверьте в банке: ${parts.length ? parts.map(([k, v]) => `${OWNER_NAME[k] || k} — ${money(v)}`).join(', ') : money(o.total)}.${hasCert ? ' Покупатель сразу увидит код сертификата.' : ''}${o.email ? ' Ему уйдёт письмо.' : ''}`, ok: 'Оплата получена' }))) return;
    await act(() => api('/orders/' + encodeURIComponent(o.id) + '/paid', { body: {}, opId: paidOp }), 'Оплата подтверждена', e.target as HTMLButtonElement);
    loadOrders();
    viewOrder(o.id);
  });
  $('#o-done')?.addEventListener('click', async e => {
    const n = o.items.filter(x => !x.cert).length;
    const track = ($('#o-track') as HTMLInputElement | null)?.value.trim() || '';
    if (!(await confirmDialog(`${ship ? 'Отправить' : 'Выдать'} заказ №${o.number}?`, { note: `Запишется продажа ${n} ${plural(n, 'пластинки', 'пластинок', 'пластинок')} на ${money(o.total)}, место продажи — «Сайт».${unpaid && o.pay_mode === 'fake' ? ' Заказ не оплачен на сайте!' : unpaid && qr ? ' Оплата по QR не подтверждена — примите оплату в магазине.' : unpaid ? ' Примите оплату в магазине.' : ''}`, ok: ship ? 'Отправлен' : 'Выдать' }))) return;
    await act(() => api('/orders/' + encodeURIComponent(o.id) + '/complete', { body: track ? { track } : {}, opId: doneOp }), ship ? 'Заказ отправлен, продажа записана' : 'Заказ выдан, продажа записана', e.target as HTMLButtonElement);
    await cat.sync().catch(() => undefined);
    loadOrders();
    viewOrder(o.id);
  });
  $('#o-cancel')?.addEventListener('click', async e => {
    const reason = await promptDialog(`Отменить заказ №${o.number}? Бронь снимется, пластинки снова появятся на сайте. Причина:`, { placeholder: 'Покупатель передумал…', ok: 'Отменить заказ', danger: true });
    if (reason === null) return;
    await act(() => api('/orders/' + encodeURIComponent(o.id) + '/cancel', { body: { reason }, opId: cancelOp }), 'Заказ отменён', e.target as HTMLButtonElement);
    loadOrders();
    viewOrder(o.id);
  });
  void S;
}
