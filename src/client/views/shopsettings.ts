// «Витрина для покупателей»: настройки сайта по разделам. Сверху — сводка: что включено и чему не хватает настройки.
// У каждой новой функции свой переключатель; всё выключенное на сайте не видно. Меняет владелец.
import { $, $$, el, html, raw, setHtml, toast, type Raw } from '../lib/dom.js';
import { api, newOpId } from '../lib/api.js';
import * as cat from '../lib/catalog.js';
import { FEATURES, MAX_PINS, normCode, type Feature } from '../../shared/codes.js';
import { isOwnerRole, setTitle, view } from '../state.js';
import { act } from './record.js';

type Settings = Record<string, string | number> & { on: Record<Feature, boolean> };
type State = 'on' | 'off' | 'need' | 'info';
const STATE: Record<State, string> = { on: 'Включено', off: 'Выключено', need: 'Нужна настройка', info: '' };

/** Где проверить, что сайт отдаёт подтверждение (после сохранения). */
function verifyLinks(s: Settings, which: 'ya' | 'g'): Raw | '' {
  const site = (() => { try { return new URL(String(s.url)).origin; } catch { return ''; } })();
  const v = String(which === 'ya' ? s.ya_verify : s.g_verify);
  if (!site || !v) return '';
  const file = which === 'ya' ? `yandex_${v}.html` : v.endsWith('.html') ? v : '';
  const url = file ? `${site}/${file}` : site + '/';
  return html`<br><b>Сохранено.</b> ${file ? 'Файл' : 'Тег — в коде главной'}: <a href="${url}" target="_blank" rel="noopener">${url.replace(/^https:\/\//, '')}</a>`;
}

interface Review { name: string; rate: number; date: string; text: string }
const reviewsOf = (s: Settings): Review[] => { try { return JSON.parse(String(s.reviews || '[]')) as Review[]; } catch { return []; } };
/** Одна строка отзыва в форме: имя, оценка, дата, текст, «Убрать». */
const reviewRow = (r: Review = { name: '', rate: 5, date: '', text: '' }) => html`<div class="panel inset stack rv-row">
  <div class="grid2"><input class="input" data-rv="name" placeholder="Имя" maxlength="60" value="${r.name}">
    <select class="input" data-rv="rate" aria-label="Оценка">${[5, 4, 3, 2, 1].map(n => html`<option value="${n}" ${r.rate === n ? 'selected' : ''}>${'★'.repeat(n)}</option>`)}</select></div>
  <input class="input" type="date" data-rv="date" value="${r.date}" aria-label="Дата отзыва">
  <textarea class="input" data-rv="text" maxlength="1500" placeholder="Текст отзыва из 2ГИС">${r.text}</textarea>
  <button class="btn small" type="button" data-rv-del>Убрать</button>
</div>`;

/** Состояние раздела: что мешает включённой функции работать (то же проверяет сервер при сохранении). */
function sectionState(s: Settings): Record<string, [State, string]> {
  const on = s.on;
  const any = (...k: Feature[]) => k.some(x => on[x]);
  const st = (k: Feature[], need = ''): [State, string] => (need ? ['need', need] : any(...k) ? ['on', ''] : ['off', '']);
  return {
    shop: [s.address && s.phone ? 'info' : 'need', s.address && s.phone ? '' : 'Укажите адрес и телефон'],
    catalog: st(['pins', 'cassettes', 'photos'], on.pins && !s.pins ? 'Закреплённые карточки включены, но список пуст' : ''),
    reviews: st(['reviews'], on.reviews && !reviewsOf(s).length && !s.gis_widget ? (s.gis_url ? 'Отзывов нет — на сайте видны только кнопки. Вставьте код виджета 2ГИС' : 'Добавьте отзывы или ссылку на 2ГИС') : ''),
    pay: st(['pay', 'pickup_discount'], on.pay && !s.pay_kn ? 'Вставьте ссылку QR Канавки' : ''),
    delivery: st(['courier', 'ozon'], any('courier', 'ozon') && !on.pay ? 'Доставка работает только с оплатой на сайте' : ''),
    cert: st(['cert'], on.cert && !on.pay ? 'Сертификат продаётся только с оплатой на сайте' : ''),
    email: st(['email'], on.email && !s.email_from ? 'Укажите адрес отправителя' : ''),
    skupka: st(['skupka']),
    avito: st(['avito']),
    seo: [s.metrika || s.ya_verify || s.g_verify ? 'on' : 'off', ''],
  };
}

export async function viewShopSettings() {
  setTitle('Витрина', 'more');
  if (!isOwnerRole()) { setHtml(view(), html`<div class="empty-state"><h2>Только для владельца</h2><p>Настройки витрины меняет владелец.</p></div>`); return; }
  const s = await api<Settings>('/shop-settings');
  const site = String(s.url || '');
  const states = sectionState(s);
  const opened = new Set<string>(JSON.parse(sessionStorage.getItem('ss-open') || '[]'));

  const hintEl = (hint: string | Raw) => (hint ? html`<span class="muted small" style="margin-top:4px">${hint}</span>` : '');
  const f = (name: string, label: string, attrs = '', hint: string | Raw = '') => html`<label class="field"><span>${label}</span><input class="input" name="${name}" value="${s[name] ?? ''}" ${raw(attrs)}>${hintEl(hint)}</label>`;
  const num = (name: string, label: string, hint: string | Raw = '') => f(name, label, 'inputmode="numeric" autocomplete="off"', hint);
  const area = (name: string, label: string, max: number, placeholder: string, hint: string | Raw = '') => html`<label class="field"><span>${label}</span><textarea class="input" name="${name}" maxlength="${max}" placeholder="${placeholder}">${s[name] ?? ''}</textarea>${hintEl(hint)}</label>`;
  const sw = (k: Feature, hint: string | Raw = '') => html`<div class="ss-sw"><label class="switch"><b>${FEATURES[k]}</b><input type="checkbox" name="on_${k}" value="1" ${s.on[k] ? 'checked' : ''}></label>${hint ? html`<p class="muted small">${hint}</p>` : ''}</div>`;
  const chip = (id: string) => { const [st] = states[id]; return st === 'info' ? '' : html`<span class="ss-st ${st}">${STATE[st]}</span>`; };
  const sec = (id: string, title: string, body: Raw) => html`<details class="panel ss-sec" id="ss-${id}" data-sec="${id}" ${opened.has(id) ? 'open' : ''}>
    <summary><span class="grow">${title}</span>${chip(id)}</summary>
    ${states[id][1] ? html`<p class="warn small">${states[id][1]}</p>` : ''}
    <div class="stack">${body}</div></details>`;
  const pinNames = String(s.pins || '').split(' ').filter(Boolean).map(id => { const r = cat.get(id); return r ? `${id} — ${r.artist}${r.album ? ', ' + r.album : ''}${r.qty > 0 ? '' : ' (нет в наличии — на сайте не показывается)'}` : `${id} — нет такой пластинки`; });

  const names: [string, string][] = [['shop', 'Магазин'], ['catalog', 'Каталог'], ['reviews', 'Отзывы из 2ГИС'], ['pay', 'Заказы и оплата'], ['delivery', 'Доставка'], ['cert', 'Подарочный сертификат'],
    ['email', 'Письма покупателю'], ['skupka', 'Покупаем пластинки'], ['avito', 'Авито'], ['seo', 'Поисковики и статистика']];
  const need = names.filter(([id]) => states[id][0] === 'need');

  setHtml(view(), html`<form class="stack" id="ss" novalidate>
    <h1>Витрина</h1>
    <p class="muted">Настройки сайта для покупателей. Новые функции включаются переключателями: пока функция выключена, на сайте её не видно. Изменения появляются на сайте в течение минуты после «Сохранить».</p>
    ${site ? html`<a class="btn block" href="${site}" target="_blank" rel="noopener">Открыть сайт</a>` : ''}
    <div class="panel flush" id="ss-sum"><ul class="menu">${names.map(([id, title]) => html`<li><a href="#/shop" data-go="${id}"><span>${title}</span>${chip(id) || html`<span class="muted">›</span>`}</a></li>`)}</ul></div>
    ${need.length ? html`<p class="warn small" id="ss-need">Нужна настройка: ${need.map(([, t]) => t).join(', ')}.</p>` : ''}

    ${sec('shop', 'Магазин', html`
      <p class="muted small">Адрес и часы — в оформлении заказа, на странице «Контакты» и в поиске; Telegram и телефон — в кнопках «Есть вопрос?».</p>
      ${f('telegram', 'Telegram — ник', 'placeholder="kanavka_store" autocapitalize="off" autocomplete="off"', 'Без @. Сообщения придут в этот аккаунт.')}
      ${f('phone', 'Телефон для покупателей', 'inputmode="tel" placeholder="+7 900 123-45-67"', 'Покупатели звонят по нему. Заказы с сайта приходят вам в MAX от бота.')}
      ${f('address', 'Адрес магазина', 'placeholder="Томск, ул. Гагарина, 39/2"')}
      ${f('hours', 'Часы работы', 'placeholder="Среда-Воскресенье с 14.00 до 20.00"')}
      ${area('about', 'Пара слов о магазине', 1000, 'Необязательно')}
      ${f('url', 'Адрес сайта', 'inputmode="url" placeholder="https://kanavka.store" autocapitalize="off"', 'Для ссылок в сообщениях и письмах.')}
      ${f('policy', 'Политика обработки персональных данных', 'inputmode="url" placeholder="https://kanavka.store/policy" autocapitalize="off"', 'Ссылка у галочки согласия в форме заказа.')}`)}

    ${sec('catalog', 'Каталог', html`
      ${sw('pins', `Эти пластинки стоят первыми в каталоге и в своих жанрах, с пометкой «Выбор магазина». До ${MAX_PINS} штук.`)}
      ${area('pins', 'Закреплённые карточки — коды по порядку', 400, 'KN000123 SD000045', 'Коды с наклеек через пробел или с новой строки. Проданные и забронированные пропускаются сами.')}
      ${pinNames.length ? html`<ul class="ss-pins small">${pinNames.map(x => html`<li>${x}</li>`)}</ul>` : ''}
      <p class="muted small"><b>Жанр «Others».</b> На сайте жанры, где меньше порога пластинок, и Non-Music собираются в один — «Others», в конце ряда жанров.</p>
      ${num('others_min', 'Порог: жанр уходит в «Others», если пластинок в нём меньше', 'Обычно 5.')}
      ${f('others_list', 'Ещё всегда в «Others» — жанры через запятую', 'placeholder="Children\'s, Latin" autocomplete="off"', 'Non-Music и Brass &amp; Military — там всегда. Названия как на сайте.')}
      ${sw('cassettes', 'Карточки с форматом «Кассета» (MC в форме пластинки) видны на сайте: в фильтре формата и на странице kanavka.store/kassety.')}
      ${sw('photos', 'В карточке пластинки на складе появляется «Свои фото» — до 3 снимков экземпляра. На сайте они идут вместо обложки Discogs.')}`)}

    ${sec('reviews', 'Отзывы из 2ГИС', html`
      ${sw('reviews', 'Блок «Мы в 2ГИС» на главной и на странице «Контакты». С кодом виджета отзывы, рейтинг и фото 2ГИС показывает сам и обновляет без вас. Без виджета — отзывы, которые вы перенесли вручную (ниже).')}
      ${area('gis_widget', 'Код виджета 2ГИС', 8000, 'Вставьте код целиком', 'Конструктор виджетов 2ГИС → ваш магазин → большой виджет → скопировать код. Сохраняются только номера магазина; после сохранения здесь будет «номер:номер».')}
      ${f('gis_url', 'Ссылка на магазин в 2ГИС', 'inputmode="url" placeholder="https://2gis.ru/tomsk/firm/…" autocapitalize="off" autocomplete="off" spellcheck="false"', 'Откройте магазин в 2ГИС → «Поделиться» → скопировать ссылку.')}
      <div class="grid2">${f('gis_rating', 'Рейтинг', 'inputmode="decimal" placeholder="4,9" autocomplete="off"')}${num('gis_count', 'Отзывов в 2ГИС')}</div>
      <p class="muted small">Рейтинг и число отзывов — подпись рядом с виджетом. Отзывы ниже нужны, только если виджета нет.</p>
      <input type="hidden" name="reviews" id="rv-json">
      <div class="stack" id="rv-list">${reviewsOf(s).map(reviewRow)}</div>
      <button class="btn block" type="button" id="rv-add">+ Добавить отзыв</button>
      <p class="muted small">До 20 отзывов, на сайте — в том же порядке. Пустой отзыв (без текста) удалится при сохранении.</p>`)}

    ${sec('pay', 'Заказы и оплата', html`
      ${sw('pay', 'На странице заказа покупатель видит QR и кнопку «Оплатить». После оплаты он нажимает «Я оплатил», вам приходит сообщение в MAX; вы сверяете поступление в банке и нажимаете «Оплата получена» в заказе. Самовывоз можно по-прежнему оплатить в магазине.')}
      ${f('pay_kn', 'Ссылка QR СБП — Канавка (коды KN)', 'inputmode="url" placeholder="https://qr.nspk.ru/…" autocapitalize="off" autocomplete="off" spellcheck="false"', 'Постоянная ссылка из кабинета Т-Банка. Сертификаты оплачиваются по ней же.')}
      ${f('pay_sd', 'Ссылка QR СБП — Стереодело (коды SD)', 'inputmode="url" placeholder="https://qr.nspk.ru/…" autocapitalize="off" autocomplete="off" spellcheck="false"', 'Если пусто — весь заказ оплачивается по ссылке Канавки. Если заполнено — в смешанном заказе два платежа, у каждого своя сумма.')}
      ${num('free_from', 'Порог, штук', 'От стольких пластинок в заказе доставка бесплатна, а при самовывозе действует скидка. Обычно 3. Ноль — порога нет: ни бесплатной доставки, ни скидки.')}
      ${sw('pickup_discount', 'Скидка тем, кто забирает сам и берёт от порога штук. На сертификат не действует.')}
      ${num('pickup_discount', 'Скидка за самовывоз, %')}
      <p class="muted small">Бронь держится 24 часа — и до оплаты по QR, и до самовывоза.</p>`)}

    ${sec('delivery', 'Доставка', html`
      <p class="muted small">Доставка включается только вместе с оплатой на сайте: заказ с доставкой оплачивается заранее.</p>
      ${sw('courier', 'Доставка вашими силами. От порога штук — бесплатно.')}
      ${num('courier_price', 'Цена курьера по Томску, ₽')}
      ${sw('ozon', 'Пункт выдачи Ozon по России. 1–2 пластинки — покупатель оплачивает доставку сам при получении; от порога штук — доставку оплачиваете вы. После отправки впишите трек-номер в заказе.')}`)}

    ${sec('cert', 'Подарочный сертификат', html`
      ${sw('cert', 'Карточка сертификата стоит первой во всём каталоге. Покупатель сам выбирает номинал; код появляется на странице заказа после «Оплата получена». В магазине код вводится в сканере как оплата чека. Продать сертификат в магазине: «Ещё» → «Сертификаты».')}
      ${num('cert_min', 'Минимальный номинал, ₽')}
      ${num('cert_step', 'Шаг номинала, ₽')}
      ${num('cert_days', 'Срок действия, дней', '365 — год.')}
      <a class="btn block" href="#/certs">Сертификаты: выпустить и проверить</a>`)}

    ${sec('email', 'Письма покупателю', html`
      ${sw('email', 'Покупателю, который оставил почту, приходят письма: заказ принят, оплата получена, заказ выдан или отправлен, заказ отменён.')}
      ${f('email_from', 'Адрес отправителя', 'inputmode="email" placeholder="zakaz@kanavka.store" autocapitalize="off" autocomplete="off"', 'Адрес на вашем домене. Ящик заводить не нужно: письма отправляет Yandex Cloud Postbox, домен подтверждается один раз в консоли облака (README, раздел «Почта»).')}
      ${f('email_reply', 'Куда приходят ответы покупателей', 'inputmode="email" placeholder="ваш обычный адрес" autocapitalize="off" autocomplete="off"', 'Ваш настоящий ящик: ответ на письмо о заказе придёт сюда.')}
      <div class="row"><input class="input grow" id="ss-mail-to" inputmode="email" placeholder="Кому отправить пробное письмо" autocapitalize="off" autocomplete="off"><button class="btn" type="button" id="ss-mail-go">Проверить</button></div>
      <p class="muted small">Проверка работает после «Сохранить»: письмо уходит с сохранённого адреса отправителя.</p>`)}

    ${sec('skupka', 'Покупаем пластинки', html`
      ${sw('skupka', html`Страница kanavka.store/skupka и ссылка на неё в подвале сайта. В поиске Томска «продать / сдать пластинки» ищут около 30 раз в месяц.`)}
      ${area('skupka_text', 'Текст страницы', 3000, 'Что покупаете, что не берёте, как оценить: прислать фото или список, принести в магазин…', 'Пустая строка — новый абзац. Кнопки «Telegram» и телефон добавятся сами.')}`)}

    ${sec('avito', 'Авито', html`
      ${sw('avito', html`Файл автозагрузки со всеми пластинками в продаже: ${site ? html`<a href="${site}/avito.xml" target="_blank" rel="noopener">${site.replace(/^https:\/\//, '')}/avito.xml</a>` : 'kanavka.store/avito.xml'}. Ссылку на него укажите в кабинете Авито → «Автозагрузка». Проданные и забронированные из файла исчезают сами.`)}
      ${f('avito_category', 'Категория Авито', 'autocomplete="off"', 'Как в шаблоне автозагрузки в вашем кабинете.')}
      ${f('avito_type', 'Вид товара', 'autocomplete="off"')}`)}

    ${sec('seo', 'Поисковики и статистика', html`
      <p class="muted small">Можно вставить весь код или тег из сервиса — нужное приложение возьмёт само.</p>
      ${f('metrika', 'Яндекс Метрика — номер счётчика', 'inputmode="numeric" placeholder="98765432" autocapitalize="off" autocomplete="off"', 'Номер — в списке счётчиков на metrika.yandex.ru. Цели там же, тип «JavaScript-событие»: reserve (бронь), cart (в корзину), phone, telegram, listen (послушали), route (как добраться).')}
      ${f('gtag', 'Google — Tag Manager или Analytics', 'placeholder="GTM-XXXXXXX или G-XXXXXXXXXX" autocapitalize="characters" autocomplete="off" spellcheck="false"', 'Номер GTM-… или G-…, можно вставить весь код Google. Внимание: Google хранит данные за рубежом — см. README, раздел «4е».')}
      ${f('ya_verify', 'Яндекс Вебмастер — код подтверждения', 'placeholder="yandex_9f3f….html или <meta …>" autocapitalize="off" autocomplete="off" spellcheck="false"', html`webmaster.yandex.ru → добавить сайт. Подходит любой способ: «HTML-файл» (имя файла или его содержимое) или «Мета-тег». Сайт сам отдаст и файл, и тег.${verifyLinks(s, 'ya')}`)}
      ${f('g_verify', 'Google Search Console — код подтверждения', 'placeholder="<meta name=&quot;google-site-verification&quot; …> или google….html" autocapitalize="off" autocomplete="off" spellcheck="false"', html`search.google.com/search-console → ресурс «Префикс URL» → «Тег HTML» (вставьте тег) или «HTML-файл» (вставьте имя файла).${verifyLinks(s, 'g')}`)}`)}

    <div class="ss-save"><button class="btn primary big block" id="ss-go">Сохранить</button></div>
  </form>`);

  const remember = () => sessionStorage.setItem('ss-open', JSON.stringify($$('.ss-sec[open]').map(d => d.dataset.sec)));
  $$<HTMLDetailsElement>('.ss-sec').forEach(d => d.addEventListener('toggle', remember));
  // сводка: открыть раздел и прокрутить к нему
  $$('#ss-sum [data-go]').forEach(a => a.addEventListener('click', e => {
    e.preventDefault();
    const d = document.getElementById('ss-' + a.dataset.go) as HTMLDetailsElement;
    d.open = true;
    d.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  }));
  // коды закреплённых карточек — как на наклейке: строчные и русские буквы исправляются при уходе из поля
  const pins = el<HTMLTextAreaElement>('#ss [name=pins]');
  pins.addEventListener('change', () => { pins.value = pins.value.split(/[\s,;]+/).map(x => normCode(x) || x).filter(Boolean).join(' '); });
  $('#ss-mail-go')!.addEventListener('click', async e => {
    const to = el<HTMLInputElement>('#ss-mail-to').value.trim();
    if (!to) { toast('Впишите адрес, куда отправить пробное письмо', 'error'); return; }
    await act(() => api('/shop-settings/test-mail', { body: { to } }), 'Письмо отправлено — проверьте ящик (и папку «Спам»)', e.target as HTMLButtonElement).catch(() => undefined);
  });
  // отзывы: добавить и убрать строку; при сохранении — собрать в скрытое поле
  const bindRow = (row: Element) => row.querySelector('[data-rv-del]')!.addEventListener('click', () => row.remove());
  $$('.rv-row').forEach(bindRow);
  $('#rv-add')!.addEventListener('click', () => {
    const box = document.createElement('div');
    setHtml(box, reviewRow());
    const row = box.firstElementChild!;
    $('#rv-list')!.append(row);
    bindRow(row);
    (row.querySelector('[data-rv=name]') as HTMLInputElement).focus();
  });
  const collect = () => {
    const v = (row: Element, k: string) => (row.querySelector(`[data-rv=${k}]`) as HTMLInputElement).value;
    el<HTMLInputElement>('#rv-json').value = JSON.stringify($$('.rv-row').map(row => ({ name: v(row, 'name'), rate: Number(v(row, 'rate')), date: v(row, 'date'), text: v(row, 'text') })));
  };
  const opId = newOpId();
  el<HTMLFormElement>('#ss').addEventListener('submit', async e => {
    e.preventDefault();
    remember();
    collect();
    // ошибку (например, «вставьте ссылку QR») act уже показал — форма остаётся как есть
    try { await act(() => api('/shop-settings', { body: Object.fromEntries(new FormData(e.target as HTMLFormElement)), opId }), 'Сохранено — на сайте обновится в течение минуты', $('#ss-go') as HTMLButtonElement); }
    catch { return; }
    viewShopSettings();
  });
}
