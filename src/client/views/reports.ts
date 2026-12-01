// Отчёты за период: продажи (выручка, где и кто продал, по дням) и движение товара (остаток после каждой операции).
import { $, $$, bindChips, dayTitle, hhmm, html, money, plural, setHtml, spinner, sstore } from '../lib/dom.js';
import { api } from '../lib/api.js';
import { addDays, localDay, parseDay } from '../../shared/time.js';
import { OWN, S, receiptLink, setTitle, view } from '../state.js';

const tz = () => S.me?.tz || 'Asia/Tomsk';
function periods(): Record<string, [string, string, string]> {
  const t = localDay(Date.now(), tz());
  const p = parseDay(t)!;
  const dow = (new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay() + 6) % 7;   // 0 — понедельник
  const mon = addDays(t, -dow);
  const first = `${p.y}-${String(p.m).padStart(2, '0')}-01`;
  const prevLast = addDays(first, -1);
  const prevFirst = prevLast.slice(0, 8) + '01';
  return {
    lastweek: ['Прошлая неделя', addDays(mon, -7), addDays(mon, -1)],
    lastmonth: ['Прошлый месяц', prevFirst, prevLast],
    week: ['Эта неделя', mon, t],
    month: ['Этот месяц', first, t],
  };
}
const releaseLine = (x: any) => [x.label, x.catno, x.year].filter(Boolean).join(' · ');
const byDayGroups = (items: any[]) => {
  const g = new Map<string, any[]>();
  for (const it of items) { const d = dayTitle(it.date); if (!g.has(d)) g.set(d, []); g.get(d)!.push(it); }
  return [...g];
};
interface St { p: string; own: string; kind: string; from: string; to: string }
const qs = (st: St, extra: Record<string, string> = {}) => new URLSearchParams({ from: st.from, to: st.to, ...(st.own ? { owner: st.own } : {}), ...extra });

async function reportPage(tab: 'sales' | 'moves', load: (st: St, rerun: () => void) => Promise<void>) {
  setTitle('Отчёты', 'more');
  const P = periods();
  const st: St = { p: 'month', own: '', kind: '', from: '', to: '', ...sstore.get('report', {}) };
  if (P[st.p]) { st.from = P[st.p][1]; st.to = P[st.p][2]; }
  if (!st.from) { st.p = 'month'; st.from = P.month[1]; st.to = P.month[2]; }
  setHtml(view(), html`<div class="stack">
    <div class="mode" role="tablist" aria-label="Отчёт">
      <a role="tab" href="#/sales" aria-pressed="${tab === 'sales'}" aria-selected="${tab === 'sales'}">Продажи</a>
      <a role="tab" href="#/moves" aria-pressed="${tab === 'moves'}" aria-selected="${tab === 'moves'}">Движение товара</a></div>
    <div class="chips wrap" id="sp">${Object.entries(P).map(([k, v]) => html`<button class="chip" data-v="${k}" aria-pressed="${st.p === k}">${v[0]}</button>`)}</div>
    <form class="grid2" id="sd">
      <label class="field"><span>С</span><input class="input" type="date" name="from" value="${st.from}" required></label>
      <label class="field"><span>По</span><input class="input" type="date" name="to" value="${st.to}" required></label>
    </form>
    <div class="chips" id="so"><button class="chip" data-v="" aria-pressed="${!st.own}">Все пластинки</button>
      ${Object.entries(OWN()).map(([k, v]) => html`<button class="chip" data-v="${k}" aria-pressed="${st.own === k}">${v}</button>`)}</div>
    <div id="rp">${spinner()}</div>
  </div>`);
  const run = async () => {
    sstore.set('report', st);
    setHtml($('#rp'), spinner());
    try { await load(st, run); }
    catch (e) { setHtml($('#rp'), html`<div class="panel warn">${(e as Error).message}</div>`); }
  };
  $$('#sp [data-v]').forEach(b => b.addEventListener('click', () => {
    st.p = b.dataset.v!; st.from = P[st.p][1]; st.to = P[st.p][2];
    $$('#sp [data-v]').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
    ($('#sd [name=from]') as HTMLInputElement).value = st.from; ($('#sd [name=to]') as HTMLInputElement).value = st.to;
    run();
  }));
  $('#sd')!.addEventListener('change', () => {
    const f = new FormData($('#sd') as HTMLFormElement);
    if (!f.get('from') || !f.get('to')) return;
    st.p = ''; st.from = String(f.get('from')); st.to = String(f.get('to'));
    $$('#sp [data-v]').forEach(x => x.setAttribute('aria-pressed', 'false'));
    run();
  });
  bindChips('so', v => { st.own = v; run(); });
  run();
}

export function viewSales() {
  return reportPage('sales', async st => {
    const rep = await api<any>('/sales?' + qs(st));
    const t = rep.total;
    const maxSrc = Math.max(1, ...rep.bySource.map((x: any) => x.sum));
    const shown = rep.items.slice(-300).reverse();
    setHtml($('#rp'), html`<div class="stack">
      <div class="stats">
        <div><b>${money(t.sum)}</b>выручка</div>
        <div><b>${t.count}</b>${plural(t.count, 'пластинка', 'пластинки', 'пластинок')}</div>
        <div><b>${t.receipts}</b>${plural(t.receipts, 'продажа', 'продажи', 'продаж')}</div>
        <div><b>${money(t.receipts ? Math.round(t.sum / t.receipts) : 0)}</b>средний чек</div>
      </div>
      ${t.returns && t.returns.count ? html`<p class="muted small" style="margin:0">Возвраты за период: ${t.returns.count} шт. на ${money(t.returns.sum)}. Уже вычтены из выручки и количества.</p>` : ''}
      ${t.profit_sum ? html`<div class="panel stack" style="--gap:4px">
        <div class="row"><span class="grow">Прибыль</span><b>${money(t.profit)}</b></div>
        <div class="row muted small"><span class="grow">выручка ${money(t.profit_sum)} − закупка ${money(t.cost)}</span><span>${t.profit_sum ? Math.round(t.profit / t.profit_sum * 100) : 0}% от выручки</span></div>
        ${t.no_cost ? html`<p class="muted small" style="margin:0">Без цены закупки — ${t.no_cost} шт. (в том числе «Мелодия» и кассеты): в прибыль не вошли.</p>` : ''}
      </div>` : ''}
      <a class="btn primary big block" href="api/sales.xlsx?${qs(st)}" download>Скачать в Excel</a>
      ${st.own ? '' : html`<div class="panel"><h2 style="margin-bottom:6px">Чьи пластинки</h2>
        <table class="table">${rep.byOwner.map((x: any) => html`<tr><td>${x.name}</td><td class="n">${x.count} шт.</td><td class="n"><b>${money(x.sum)}</b></td></tr>`)}</table></div>`}
      <div class="panel stack">
        <h2>Где продали</h2>
        ${rep.bySource.map((x: any) => html`<div class="src-row"><div class="row"><span class="grow">${x.name}</span><span class="muted small">${x.count} шт.</span><b>${money(x.sum)}</b></div>
          <div class="bar"><div style="width:${(Math.max(0, x.sum) / maxSrc) * 100}%"></div></div></div>`)}
      </div>
      ${rep.byUser.length ? html`<div class="panel"><h2 style="margin-bottom:6px">Кто продал</h2>
        <table class="table">${rep.byUser.map((x: any) => html`<tr><td>${x.user}</td><td class="n">${x.count} шт.</td><td class="n">${money(x.sum)}</td></tr>`)}</table></div>` : ''}
      ${shown.length ? html`<h2>Продажи по дням</h2>${byDayGroups(shown).map(([day, ms]) => html`<div>
        <div class="row" style="margin-bottom:6px"><h3 class="grow">${day}</h3><span class="muted small">${ms.reduce((a, m) => a + m.count, 0)} шт., ${money(ms.reduce((a, m) => a + m.sum, 0))}</span></div>
        <div class="panel flush"><ul class="list">${ms.map(m => html`<li class="mv${m.kind === 'return' ? ' ret' : ''}">
          <span class="delta ${m.count < 0 ? 'plus' : 'minus'}">${m.count < 0 ? '+' + -m.count : '−' + m.count}</span>
          <a class="grow" href="#/r/${encodeURIComponent(m.record_id)}"><b>${m.artist || m.record_id}</b>, ${m.album}
            <div class="muted small">${[releaseLine(m), m.record_id, m.owner_name].filter(Boolean).join(' · ')}</div>
            <div class="muted small">${m.kind !== 'sale' || m.cancels ? m.kind_name + ', ' : ''}${hhmm(m.date)}, ${m.source_name}, ${m.user}${m.note ? ', ' + m.note : ''}</div></a>
          <span class="r"><b>${money(m.sum)}</b>${Math.abs(m.count) > 1 ? html`<br><span class="muted small">${Math.abs(m.count)} × ${money(m.price)}</span>` : ''}<br>${receiptLink(m.rkey)}</span>
        </li>`)}</ul></div></div>`)}
        ${rep.items.length > shown.length ? html`<p class="muted small">Показаны последние ${shown.length} из ${rep.items.length}. Полный список — в Excel.</p>` : ''}`
      : html`<div class="empty-state"><h2>Продаж не было</h2><p>За выбранный период продаж нет.</p></div>`}
    </div>`);
  });
}

const MOVE_KINDS = [['', 'Все'], ['receipt', 'Приход'], ['sale', 'Продажи и возвраты'], ['writeoff', 'Списание'], ['adjust', 'Корректировки и ревизии'], ['transfer', 'Переводы']];
export function viewMoves() {
  return reportPage('moves', async (st, rerun) => {
    const rep = await api<any>('/moves/report?' + qs(st, st.kind ? { kind: st.kind } : {}));
    const t = rep.totals;
    const card = (name: string, x: any) => html`<div class="panel turn-card"><h3>${name}</h3><div class="turn-grid">
      <div><span>На начало</span><b>${x.start}</b></div><div><span>Приход</span><b class="good">+${x.receipt}</b></div><div><span>Продано</span><b class="bad">−${x.sold}</b></div>
      <div><span>Списано</span><b class="bad">−${x.writeoff}</b></div><div><span>Корректировки</span><b>${x.adjust > 0 ? '+' : ''}${x.adjust}</b></div><div><span>На конец</span><b>${x.end}</b></div></div></div>`;
    setHtml($('#rp'), html`<div class="stack">
      ${st.own ? card((OWN() as Record<string, string>)[st.own], t) : html`${card('Всего', t)}<div class="turn-pair">${rep.byOwner.map((x: any) => card(x.name, x))}</div>`}
      <p class="muted small" style="margin-top:6px">Остатки в экземплярах. Выручка за период: ${money(t.revenue)}. Корректировки — исправления количества и ревизии.</p>
      <a class="btn primary big block" href="api/moves.xlsx?${qs(st)}" download>Скачать в Excel: операции и оборот по пластинкам</a>
      <div class="chips wrap" id="mk">${MOVE_KINDS.map(([k, v]) => html`<button class="chip" data-v="${k}" aria-pressed="${st.kind === k}">${v}</button>`)}</div>
      ${rep.items.length ? html`${byDayGroups(rep.items).map(([day, ms]) => html`<div>
        <h3 style="margin-bottom:6px">${day}</h3>
        <div class="panel flush"><ul class="list">${ms.map(m => html`<li class="mv">
          <span class="delta ${m.delta < 0 ? 'minus' : 'plus'}">${m.delta > 0 ? '+' : ''}${m.delta}</span>
          <a class="grow" href="#/r/${encodeURIComponent(m.record_id)}"><b>${m.artist || m.record_id}</b>, ${m.album}
            <div class="muted small">${[releaseLine(m), m.record_id, m.owner_name].filter(Boolean).join(' · ')}</div>
            <div class="small">${m.kind_name}${m.kind === 'sale' || m.kind === 'return' ? `, ${m.source_name}, ${money(m.price)}` : ''}${m.note ? ', ' + m.note : ''}</div>
            <div class="muted small">${hhmm(m.date)}, ${m.user}</div></a>
          <span class="r"><span class="muted small">остаток</span><b class="bal">${m.balance ?? '—'}</b>${receiptLink(m.rkey)}</span>
        </li>`)}</ul></div></div>`)}
        ${rep.itemsTotal > rep.items.length ? html`<p class="muted small">Показаны последние ${rep.items.length} из ${rep.itemsTotal}. Полный список — в Excel.</p>` : ''}`
      : html`<div class="empty-state"><h2>Операций не было</h2><p>За выбранный период таких операций нет.</p></div>`}
    </div>`);
    bindChips('mk', v => { st.kind = v; rerun(); });
  });
}
