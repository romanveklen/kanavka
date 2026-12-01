// «Уведомления»: включить на этом телефоне продажи в магазине, на Авито и заказы с сайта; владельцу — кому что приходит.
import { $, $$, html, setHtml, toast, when, type Raw } from '../lib/dom.js';
import { api } from '../lib/api.js';
import { currentSub, deviceName, disablePush, enablePush, isIos, pushState, type PushState } from '../lib/push.js';
import { isOwnerRole, setTitle, view } from '../state.js';

interface Info {
  enabled: boolean; key: string; events: Record<string, string>; allowed: string[];
  devices: { id: string; device: string; events: string[]; created_at: string; ok_at: string | null; endpoint: string }[];
  policy?: Record<string, string[]>; roles?: Record<string, string>; people?: { login: string; name: string; devices: number }[];
}

const IOS_STEPS = html`<ol class="steps small">
  <li>Откройте склад в <b>Safari</b> (не в другом браузере).</li>
  <li>Нажмите «Поделиться» <span aria-hidden="true">⎙</span> → <b>«На экран „Домой“»</b> → «Добавить».</li>
  <li>Откройте склад с иконки на экране «Домой», войдите и вернитесь сюда: «Ещё» → «Уведомления».</li>
</ol><p class="muted small" style="margin:0">Нужен iOS 16.4 или новее. В обычной вкладке Safari iPhone уведомления не показывает.</p>`;

function stateBlock(st: PushState, info: Info, here: Info['devices'][number] | undefined): Raw {
  if (!info.enabled) return html`<div class="panel warn small">Уведомления пока не настроены на сервере. Владелец: выполните <code>./kanavka.sh deploy</code> — ключ создастся сам.</div>`;
  if (!info.allowed.length) return html`<div class="panel small">Для вашей роли уведомления выключены. Их включает владелец: «Ещё» → «Уведомления» → «Кому приходят».</div>`;
  if (st === 'ios-browser') return html`<div class="panel stack"><b>Сначала добавьте склад на экран «Домой»</b>${IOS_STEPS}</div>`;
  if (st === 'unsupported') return html`<div class="panel warn small">Этот браузер не умеет получать уведомления. На iPhone — склад с экрана «Домой», на Android — Chrome.</div>`;
  if (st === 'denied') return html`<div class="panel warn small">Уведомления для склада запрещены в настройках телефона. ${isIos() ? 'Настройки iPhone → Уведомления → Канавка → «Допуск уведомлений».' : 'Настройки браузера → Уведомления → разрешить для этого сайта.'} Потом вернитесь сюда.</div>`;
  const evs = here?.events || info.allowed;
  return html`<form class="panel stack" id="nt-form">
    <div class="row"><b class="grow">На этом телефоне</b><span class="ord-st ${st === 'on' && here ? 'paid' : 'expired'}">${st === 'on' && here ? 'включены' : 'выключены'}</span></div>
    ${info.allowed.map(e => html`<label class="switch"><span>${info.events[e]}</span><input type="checkbox" name="ev" value="${e}" ${evs.includes(e) ? 'checked' : ''}></label>`)}
    <button class="btn primary block" id="nt-on">${st === 'on' && here ? 'Сохранить' : 'Включить уведомления'}</button>
    ${st === 'on' && here ? html`<div class="row"><button class="btn grow" type="button" id="nt-test">Проверить</button><button class="btn grow" type="button" id="nt-off">Выключить</button></div>` : ''}
    <p class="muted small" style="margin:0">О своих продажах уведомление не приходит — только о продажах других.</p>
  </form>`;
}

function ownerBlock(info: Info): Raw | '' {
  if (!info.policy || !info.roles) return '';
  const roles = Object.entries(info.roles);
  return html`<form class="panel stack" id="nt-policy">
    <b>Кому приходят</b>
    <p class="muted small" style="margin:0">Отметьте, какие роли могут получать каждое уведомление. Каждый человек ещё включает их на своём телефоне.</p>
    <div class="nt-grid" style="grid-template-columns: minmax(0, 1fr) repeat(${roles.length}, 64px)">
      <span></span>${roles.map(([, n]) => html`<span class="muted small nt-h">${n}</span>`)}
      ${Object.entries(info.events).map(([e, name]) => html`<span class="small">${name}</span>${roles.map(([r, rn]) => html`<input type="checkbox" name="${e}" value="${r}" aria-label="${name}: ${rn}" ${info.policy![e]?.includes(r) ? 'checked' : ''}>`)}`)}
    </div>
    <button class="btn block">Сохранить правила</button>
    ${info.people?.length ? html`<p class="muted small" style="margin:0">Включили: ${info.people.map(p => `${p.name}${p.devices > 1 ? ` (${p.devices} устр.)` : ''}`).join(', ')}.</p>` : html`<p class="muted small" style="margin:0">Пока никто не включил уведомления.</p>`}
  </form>`;
}

export async function viewNotify() {
  setTitle('Уведомления', 'more');
  const [info, st, sub] = await Promise.all([api<Info>('/push'), pushState(), currentSub()]);
  const here = sub ? info.devices.find(d => d.endpoint === sub.endpoint) : undefined;
  const others = info.devices.filter(d => d !== here);
  setHtml(view(), html`<div class="stack">
    <h1>Уведомления</h1>
    <p class="muted small" style="margin:0">Продажа в магазине, на Авито, заказ с сайта — сразу на телефон, даже когда склад закрыт.</p>
    ${stateBlock(st, info, here)}
    ${others.length ? html`<div class="panel stack small"><b>Другие ваши устройства</b>
      <ul class="hist">${others.map(d => html`<li><span class="grow">${d.device}, с ${when(d.created_at)}${d.ok_at ? `, последнее — ${when(d.ok_at)}` : ''}</span><button class="btn small" type="button" data-off="${d.id}">Отключить</button></li>`)}</ul></div>` : ''}
    ${isOwnerRole() ? ownerBlock(info) : ''}
  </div>`);

  const events = () => $$<HTMLInputElement>('#nt-form [name=ev]').filter(x => x.checked).map(x => x.value);
  $('#nt-form')?.addEventListener('submit', async e => {
    e.preventDefault();
    const btn = $<HTMLButtonElement>('#nt-on')!;
    btn.disabled = true;
    try {
      const s = await enablePush(info.key);
      await api('/push/subscribe', { body: { subscription: s.toJSON(), events: events(), device: deviceName() } });
      toast('Уведомления включены');
      await viewNotify();
    } catch (err) {
      toast(String((err as Error)?.message || err), 'error');
      btn.disabled = false;
    }
  });
  $('#nt-test')?.addEventListener('click', async () => {
    try { await api('/push/test', { body: { endpoint: sub!.endpoint } }); toast('Отправлено — уведомление придёт через пару секунд'); } catch (err) { toast(String((err as Error)?.message || err), 'error'); }
  });
  $('#nt-off')?.addEventListener('click', async () => {
    const ep = await disablePush();
    if (ep) await api('/push/unsubscribe', { body: { endpoint: ep } }).catch(() => undefined);
    toast('Уведомления на этом телефоне выключены');
    await viewNotify();
  });
  for (const b of $$<HTMLButtonElement>('[data-off]')) b.addEventListener('click', async () => {
    await api('/push/unsubscribe', { body: { id: b.dataset.off } });
    await viewNotify();
  });
  $('#nt-policy')?.addEventListener('submit', async e => {
    e.preventDefault();
    const policy: Record<string, string[]> = {};
    for (const ev of Object.keys(info.events)) policy[ev] = $$<HTMLInputElement>(`#nt-policy input[name="${ev}"]`).filter(x => x.checked).map(x => x.value);
    await api('/push/policy', { body: { policy } });
    toast('Правила сохранены');
    await viewNotify();
  });
}
