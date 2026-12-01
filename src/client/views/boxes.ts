// Ящики: три — «Мелодия», «Зарубежные», «Оценка». Пластинки из «Оценки» на сайт не попадают, пока их не переложат.
// Старые ящики (из прежних версий) одной кнопкой переносятся в эти три и удаляются.
import { $, html, plural, setHtml } from '../lib/dom.js';
import { api, newOpId } from '../lib/api.js';
import * as cat from '../lib/catalog.js';
import { confirmDialog } from '../lib/dialog.js';
import { boxName, isOwnerRole, setTitle, view } from '../state.js';
import { act } from './record.js';
import { BOX_KINDS, MAIN_BOXES, type BoxKind } from '../../shared/catalog.js';

interface Box { box: string; name: string; titles: number; copies: number; kind: BoxKind; kind_set: boolean }
interface Plan { moving: number; busy?: boolean; targets: { box: string; titles: number; copies: number }[]; old: { box: string; titles: number; to: string[] }[] }

const NOTE: Record<string, string> = {
  [BOX_KINDS.melodiya]: 'Советские пластинки: лейбл «Мелодия» или страна СССР.',
  [BOX_KINDS.foreign]: 'Зарубежные издания.',
  [BOX_KINDS.appraisal]: 'Ещё не оценены — на сайте не показываются. Оценили и переложили в «Мелодию» или «Зарубежные» — появятся на сайте.',
};
const n = (x: number) => `${x} ${plural(x, 'позиция', 'позиции', 'позиций')}`;

export async function viewBoxes() {
  setTitle('Ящики', 'more');
  const [list, plan] = await Promise.all([api<Box[]>('/boxes'), api<Plan>('/boxes/merge')]);
  cat.setBoxNames(list.filter(b => b.name || !b.titles || b.kind_set).map(b => ({ box: b.box, name: b.name, kind: b.kind_set ? b.kind : '' })));
  const main = MAIN_BOXES.map(name => list.find(b => b.box === name) || { box: name, titles: 0, copies: 0 });
  const owner = isOwnerRole();
  const pending = plan.old.length > 0 || plan.moving > 0;
  setHtml(view(), html`<div class="stack">
    <h1>Ящики</h1>
    <div class="panel flush"><ul class="bx-list">${main.map(b => html`<li class="bx-main ${b.box === BOX_KINDS.appraisal ? 'bx-appr' : ''}">
      <div class="bx-t"><b>${b.box}</b><span class="muted small">${NOTE[b.box]}</span></div>
      <div class="bx-n"><b>${b.copies} шт.</b><span class="muted small">${n(b.titles)}</span></div>
    </li>`)}</ul></div>
    ${pending ? html`<section class="panel stack" id="bx-merge">
      <b>Перейти на три ящика</b>
      <p class="muted small" style="margin:0">Все пластинки — в наличии, проданные, из архива и без ящика — переедут в «Мелодию», «Зарубежные» или «Оценку». Куда — по самой пластинке: лейбл «Мелодия» или страна СССР → «Мелодия», остальные → «Зарубежные». Из ящиков, отмеченных «Оценкой», — в «Оценку».</p>
      <table class="bx-plan small"><tbody>${plan.targets.map(t => html`<tr><td>${t.box}</td><td class="num">будет ${n(t.titles)}, ${t.copies} шт.</td></tr>`)}</tbody></table>
      <details><summary class="small">Старые ящики, которые удалятся: ${plan.old.length}</summary>
        <ul class="small bx-old">${plan.old.map(o => html`<li>${boxName(o.box)} — ${o.titles ? `${n(o.titles)} → ${o.to.join(', ')}` : 'пусто'}</li>`)}</ul></details>
      ${plan.busy ? html`<p class="appr-note small" style="margin:0">Идёт ревизия — сначала завершите или отмените её, потом переносите.</p>` : owner ? html`<button class="btn primary block" type="button" id="bx-merge-go">Перенести и удалить старые ящики</button>` : html`<p class="muted small" style="margin:0">Перенести может владелец.</p>`}
      <p class="muted small" style="margin:0">Физически разложите пластинки по трём ящикам так же. Если какая-то легла не туда — переложите её в каталоге (список ящиков у каждой пластинки) или ревизией по ящику.</p>
    </section>` : ''}
  </div>`);

  $('#bx-merge-go')?.addEventListener('click', async () => {
    const ok = await confirmDialog(`Перенести ${n(plan.moving)} в три ящика и удалить ${plan.old.length} ${plural(plan.old.length, 'старый ящик', 'старых ящика', 'старых ящиков')}? Отменить это нельзя.`, { ok: 'Перенести' });
    if (!ok) return;
    try { await act(() => api('/boxes/merge', { body: {}, opId: newOpId() }), 'Готово: пластинки в трёх ящиках, старые ящики удалены', $('#bx-merge-go') as HTMLButtonElement); } catch { return; }
    await cat.sync().catch(() => undefined);
    viewBoxes();
  });
}
