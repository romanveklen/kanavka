// «Сертификаты»: проверить код, выпустить сертификат при продаже в магазине, список выпущенных с остатками.
// Оплата чека сертификатом — в сканере («Оплата сертификатом»). Выпускает и видит список сотрудник или владелец.
import { $, $$, el, html, money, setHtml, toast, when } from '../lib/dom.js';
import { api, newOpId } from '../lib/api.js';
import { confirmDialog } from '../lib/dialog.js';
import { fmtCert, normCert } from '../../shared/codes.js';
import { isCashier, setTitle, view } from '../state.js';
import { act } from './record.js';

interface Cert {
  code: string; code_fmt: string; nominal: number; balance: number; created_at: string; expires_ms: number; order_number: number | null; by: string;
  expired: boolean; active: boolean; log: { at: string; used: number; by: string; back?: boolean }[];
}
interface List { certs: Cert[]; total: { count: number; sold: number; used: number; left: number } }
const day = (ms: number) => new Date(ms).toLocaleDateString('ru-RU');
const state = (c: Cert) => (c.expired ? 'истёк' : c.balance <= 0 ? 'использован' : c.balance < c.nominal ? `остаток ${money(c.balance)}` : 'не использован');

function card(c: Cert) {
  return html`<div class="panel stack" id="ce-found">
    <div class="row"><b class="grow cert-code">${c.code_fmt}</b><span class="ord-st ${c.active ? 'paid' : 'expired'}">${state(c)}</span></div>
    <div class="muted small">Номинал ${money(c.nominal)}, выпущен ${when(c.created_at)}${c.order_number ? `, заказ №${c.order_number}` : c.by ? `, ${c.by}` : ''}. Действует до ${day(c.expires_ms)}.</div>
    ${c.log.length ? html`<ul class="hist small">${c.log.map(l => html`<li><span class="grow">${when(l.at)}${l.by ? ', ' + l.by : ''}</span><span>${l.back ? 'возврат +' + money(-l.used) : '−' + money(l.used)}</span></li>`)}</ul>` : ''}
    ${c.active ? html`<p class="muted small" style="margin:0">Принять в оплату: «Сканер» → «Оплата сертификатом» → этот код.</p>` : ''}
  </div>`;
}

export async function viewCerts() {
  setTitle('Сертификаты', 'more');
  const staff = !isCashier();
  const [list, st] = await Promise.all([staff ? api<List>('/certs') : Promise.resolve(null), staff ? api<Record<string, number>>('/shop-settings') : Promise.resolve({} as Record<string, number>)]);
  const min = Number(st.cert_min) || 2000, step = Number(st.cert_step) || 500;
  setHtml(view(), html`<div class="stack">
    <h1>Сертификаты</h1>
    <div class="panel stack">
      <b>Проверить код</b>
      <div class="row"><input class="input grow" id="ce-code" maxlength="20" autocapitalize="characters" autocomplete="off" spellcheck="false" placeholder="XXXX-XXXX-XXXX" aria-label="Код сертификата"><button class="btn" id="ce-check" type="button">Проверить</button></div>
    </div>
    <div id="ce-res"></div>
    ${staff ? html`<form class="panel stack" id="ce-new" novalidate>
      <b>Продать сертификат в магазине</b>
      <p class="muted small" style="margin:0">Примите оплату, выпустите сертификат и передайте покупателю код. Номинал — от ${money(min)} с шагом ${money(step)}.</p>
      <div class="row"><label class="price-in grow"><input class="input" id="ce-nom" inputmode="numeric" value="${min}" aria-label="Номинал"><span>₽</span></label>
        <button class="btn" type="button" data-step="-1" aria-label="Меньше">−</button><button class="btn" type="button" data-step="1" aria-label="Больше">+</button></div>
      <button class="btn primary block" id="ce-issue">Выпустить сертификат</button>
    </form>` : ''}
    ${list ? html`<div class="panel stack" id="ce-total"><b>Всего выпущено: ${list.total.count}</b>
        <div class="muted small">Продано на ${money(list.total.sold)}, использовано ${money(list.total.used)}, действующий остаток ${money(list.total.left)}.</div></div>
      ${list.certs.length ? html`<div class="panel flush"><ul class="list" id="ce-list">${list.certs.map(c => html`<li><button type="button" class="item" data-code="${c.code}">
        <div class="t"><div class="artist cert-code">${c.code_fmt}</div><div class="meta">${money(c.nominal)} · ${when(c.created_at)}${c.order_number ? ` · заказ №${c.order_number}` : ''}</div></div>
        <span class="ord-st ${c.active ? 'paid' : 'expired'}">${state(c)}</span></button></li>`)}</ul></div>` : ''}` : ''}
  </div>`);
  const show = async (raw: string) => {
    const code = normCert(raw);
    if (code.length !== 12) { toast('Код — 12 букв и цифр', 'error'); return; }
    try { setHtml($('#ce-res'), card(await api<Cert>('/certs/' + code))); $('#ce-res')!.scrollIntoView({ block: 'nearest' }); }
    catch (e) { setHtml($('#ce-res'), html`<div class="panel warn" id="ce-miss">${(e as Error).message}</div>`); }
  };
  const inp = el<HTMLInputElement>('#ce-code');
  inp.addEventListener('input', () => { const v = fmtCert(normCert(inp.value).slice(0, 12)); if (v !== inp.value) inp.value = v; });
  inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); show(inp.value); } });
  $('#ce-check')!.addEventListener('click', () => show(inp.value));
  $$('#ce-list [data-code]').forEach(b => b.addEventListener('click', () => { inp.value = fmtCert(b.dataset.code!); show(b.dataset.code!); }));
  const nom = $('#ce-nom') as HTMLInputElement | null;
  $$('#ce-new [data-step]').forEach(b => b.addEventListener('click', () => { nom!.value = String(Math.max(min, (Math.round(Number(nom!.value) / step) || 0) * step + Number(b.dataset.step) * step)); }));
  let opId = newOpId();
  $('#ce-new')?.addEventListener('submit', async e => {
    e.preventDefault();
    const nominal = Number(nom!.value.replace(/\D/g, ''));
    if (!nominal || nominal < min || nominal % step) { toast(`Номинал — от ${money(min)} с шагом ${money(step)}`, 'error'); return; }
    if (!(await confirmDialog(`Выпустить сертификат на ${money(nominal)}?`, { note: 'Оплата уже принята? Сертификат начнёт действовать сразу.', ok: 'Выпустить' }))) return;
    const c = await act(() => api<Cert>('/certs', { body: { nominal }, opId }), `Сертификат на ${money(nominal)} выпущен`, $('#ce-issue') as HTMLButtonElement);
    opId = newOpId();
    await viewCerts();
    setHtml($('#ce-res'), card(c));
    $('#ce-res')!.scrollIntoView({ block: 'nearest' });
  });
}
