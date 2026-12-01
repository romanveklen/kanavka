// Чек: состав операции, возврат по строке, отмена всего чека за последние сутки.
import { $, $$, html, lstore, money, plural, raw, setHtml, when } from '../lib/dom.js';
import { api, newOpId } from '../lib/api.js';
import * as cat from '../lib/catalog.js';
import { confirmDialog } from '../lib/dialog.js';
import { cover, isCashier, setTitle, view } from '../state.js';
import { isUntracked } from '../../shared/codes.js';
import { act } from './record.js';

export async function viewReceipt(key: string) {
  const c = await api<any>('/receipts/' + encodeURIComponent(key));
  setTitle('Чек', 'more');
  const isSale = c.kind === 'sale';
  const cancelled = c.status === 'cancelled';
  const staff = !isCashier();   // продавец смотрит чек, но возврат и отмену оформляет сотрудник
  setHtml(view(), html`<div class="stack">
    <div><div class="muted small">${c.kind_name}${isSale ? ', ' + c.source_name : ''}</div>
      <h1>Чек от ${when(c.date)}</h1>
      <div class="muted">${c.user}${c.note ? ', ' + c.note : ''}</div>
      ${cancelled ? html`<div class="warn small" style="margin-top:8px">Чек отменён: остатки возвращены, в отчётах его нет.</div>` : c.status === 'partial' ? html`<div class="warn small" style="margin-top:8px">Часть строк чека отменена.</div>` : ''}</div>
    ${isSale && c.discount ? html`<div class="panel row"><span class="grow">Скидка на чек <b>${c.discount}%</b></span><span class="muted small">без скидки было бы ${money(c.items.filter((x: any) => !x.cancelled).reduce((a: number, x: any) => a + x.count * (x.full ?? x.price ?? 0), 0))}</span></div>` : ''}
    ${isSale && c.cert ? html`<div class="panel row" id="rc-cert"><span class="grow">Оплачено сертификатом <b>${money(c.cert.used)}</b></span><span class="muted small">${c.cert.code_fmt}</span></div>` : ''}
    ${isSale ? html`<div class="stats">
      <div><b>${money(c.total.sum)}</b>${c.total.count} шт. в чеке</div>
      <div><b>${money(c.total.net)}</b>${c.total.returned ? html`итого, возвраты <span class="bad">−${money(c.total.returned)}</span>` : 'итого'}</div>
    </div>` : html`<div class="stats"><div><b>${c.total.count}</b>шт.</div><div><b>${c.items.length}</b>${plural(c.items.length, 'позиция', 'позиции', 'позиций')}</div></div>`}
    <div class="panel flush"><ul class="list">${c.items.map((it: any) => html`<li class="rc-item${it.cancelled ? ' cancelled' : ''}">
      <a class="item" ${isUntracked(it.id) ? '' : raw(`href="#/r/${encodeURIComponent(it.id)}"`)}>${cover(it)}
        <div class="t"><div class="artist">${it.artist || it.id}</div><div class="album">${it.album || ''}</div>
          <div class="meta">${[it.id, it.condition, isSale && it.returned ? `возвращено ${it.returned}` : '', it.cancelled ? 'строка отменена' : ''].filter(Boolean).join(', ')}</div></div>
        <div class="small" style="text-align:right">${it.count} шт.${isSale ? html`<br><b>${money(it.sum)}</b>${it.count > 1 ? html`<br><span class="muted">${it.count} × ${money(it.price)}</span>` : ''}${it.full != null && it.full !== it.price ? html`<br><s class="muted">${money(it.full)}</s>` : ''}` : ''}</div></a>
      ${it.returnable && staff ? html`<div class="rc-ret"><button class="btn ghost small" data-ret="${it.id}">Возврат</button>
        <form class="stack hidden" data-retf="${it.id}">
          <div class="grid2">
            <label class="field"><span>Сумма за шт., ₽</span><input class="input" name="price" inputmode="numeric" pattern="\\d+" required value="${it.price ?? ''}"></label>
            <label class="field"><span>Количество, до ${it.returnable}</span><input class="input" name="count" inputmode="numeric" pattern="\\d+" value="1"></label></div>
          <label class="field"><span>Причина</span><input class="input" name="note" placeholder="Брак, не подошла…" maxlength="300"></label>
          <button class="btn primary">Оформить возврат</button></form></div>` : ''}
    </li>`)}</ul></div>
    ${c.returns.length ? html`<div class="panel"><h2 style="margin-bottom:6px">Возвраты по чеку</h2><ul class="hist">${c.returns.map((x: any) => html`<li class="${x.cancelled ? 'cancelled' : ''}">
      <span class="delta plus">+${x.count}</span><span class="grow">${x.artist}, ${money(x.price)} за шт.${x.cancelled ? ' (возврат отменён)' : ''}${x.note ? html`<br><span class="muted small">${x.note}</span>` : ''}</span>
      <span class="muted small" style="text-align:right">${when(x.date)}<br>${x.user}</span></li>`)}</ul></div>` : ''}
    ${!staff ? '' : c.canUndo ? html`<div class="panel stack"><p class="muted small" style="margin:0">Отмена вернёт остатки, как будто операции не было (в журнале останутся обе записи). Для покупателя, который принёс пластинку, оформляйте возврат.</p>
      <button class="btn danger block" id="rc-undo">Отменить чек целиком</button></div>`
      : cancelled ? '' : html`<p class="muted small">Отменить чек нельзя: ${c.why}</p>`}
  </div>`);
  $$('[data-ret]').forEach(b => b.addEventListener('click', () => { b.classList.add('hidden'); $(`[data-retf="${b.dataset.ret}"]`)!.classList.remove('hidden'); }));
  $$<HTMLFormElement>('[data-retf]').forEach(f => {
    const opId = newOpId();
    f.addEventListener('submit', async e => {
      e.preventDefault();
      const d = new FormData(f);
      await act(() => api(`/records/${encodeURIComponent(f.dataset.retf!)}/move`, { body: { kind: 'return', receipt: c.key, price: d.get('price'), count: d.get('count'), note: d.get('note') }, opId }),
        'Возврат оформлен', f.querySelector('button') as HTMLButtonElement);
      cat.sync().catch(() => undefined);
      viewReceipt(key);
    });
  });
  $('#rc-undo')?.addEventListener('click', async e => {
    if (!(await confirmDialog(`Отменить чек: ${c.items.length} ${plural(c.items.length, 'строка', 'строки', 'строк')}?`, { note: 'Остатки вернутся как были.', ok: 'Отменить чек', cancel: 'Не отменять', danger: true }))) return;
    await act(() => api(`/receipts/${encodeURIComponent(c.key)}/undo`, { body: {} }), 'Чек отменён', e.target as HTMLButtonElement);
    const lr = lstore.get<{ key: string } | null>('last-receipt', null); if (lr && lr.key === c.key) lstore.set('last-receipt', null);
    cat.sync().catch(() => undefined);
    viewReceipt(key);
  });
}
