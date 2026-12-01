// Discogs: поиск релиза и данные релиза. Все запросы идут с сервера, токен — только в переменной окружения.
// Ограничение Discogs — 60 запросов в минуту: не чаще раза в 1,1 с на копию функции, без длинной очереди —
// если ждать пришлось бы дольше 5 секунд, сразу отвечаем «попробуйте через минуту».
import { HttpError } from '../errors.js';

export interface DiscogsResult {
  id: number; title: string; year: number | null; country: string; label: string; catno: string;
  format: string; thumb: string; master_id: number | null;
  /** сообщество Discogs из результатов поиска: в коллекциях / в списках желаний */
  have?: number | null; want?: number | null;
}
export interface Release {
  id: number; uri: string; title: string; artists: string; year: number | null; released: string; country: string;
  labels: { name: string; catno: string }[]; formats: string[]; genres: string[]; styles: string[]; barcodes: string[];
  tracklist: { pos: string; title: string; dur: string }[]; master_id: number | null; image: string; thumb: string;
  lowest_price: number | null; num_for_sale: number | null; fetched_at: string;
  /** сообщество Discogs: у скольких в коллекции и в списке желаний (популярность для витрины) */
  have?: number | null; want?: number | null;
}
export interface DiscogsClient {
  enabled(): boolean;
  search(q: { artist?: string; album?: string; year?: number | null; country?: string; q?: string }): Promise<DiscogsResult[]>;
  /** по каталожному номеру с конверта или яблока (С60—12345-6): варианты написания, «Мелодия» вперёд */
  searchCatno(catno: string): Promise<DiscogsResult[]>;
  searchBarcode(code: string): Promise<DiscogsResult[]>;
  release(id: number): Promise<Release>;
}

export interface DiscogsOptions {
  token: string;
  api: string;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  spacingMs?: number;
  maxWaitMs?: number;
}

const UA = 'KanavkaInventory/2.0';

export function trimRelease(r: any, nowIso: string): Release {
  const img = (r.images || []).find((i: any) => i.type === 'primary') || (r.images || [])[0] || {};
  return {
    id: Number(r.id),
    uri: String(r.uri || ''),
    title: String(r.title || ''),
    artists: (r.artists || []).map((a: any) => String(a.name || '').replace(/ \(\d+\)$/, '')).join(', '),
    year: r.year ? Number(r.year) : null,
    released: String(r.released || ''),
    country: String(r.country || ''),
    labels: (r.labels || []).map((l: any) => ({ name: String(l.name || '').replace(/ \(\d+\)$/, ''), catno: String(l.catno || '') })),
    formats: (r.formats || []).map((f: any) => [Number(f.qty) > 1 ? `${f.qty}×` : '', f.name, ...(f.descriptions || [])].filter(Boolean).join(' ')),
    genres: r.genres || [],
    styles: r.styles || [],
    barcodes: [...new Set<string>((r.identifiers || []).filter((i: any) => /barcode/i.test(i.type || ''))
      .map((i: any) => String(i.value || '').replace(/\D/g, '')).filter((v: string) => v.length >= 8 && v.length <= 14))],
    tracklist: (r.tracklist || []).filter((t: any) => t.type_ === 'track' || !t.type_).map((t: any) => ({ pos: String(t.position || ''), title: String(t.title || ''), dur: String(t.duration || '') })),
    master_id: r.master_id || null,
    image: String(img.uri || ''),
    thumb: String(img.uri150 || ''),
    lowest_price: r.lowest_price ?? null,
    num_for_sale: r.num_for_sale ?? null,
    have: Number.isFinite(Number(r.community?.have)) && r.community?.have != null ? Number(r.community.have) : null,
    want: Number.isFinite(Number(r.community?.want)) && r.community?.want != null ? Number(r.community.want) : null,
    fetched_at: nowIso,
  };
}

function pickResult(r: any): DiscogsResult {
  return {
    id: Number(r.id),
    title: String(r.title || ''),
    year: r.year ? Number(r.year) : null,
    country: String(r.country || ''),
    label: (r.label || []).slice(0, 2).join(', '),
    catno: String(r.catno || ''),
    format: (r.format || []).join(', '),
    thumb: String(r.thumb || r.cover_image || ''),
    master_id: r.master_id || null,
    have: r.community?.have != null && Number.isFinite(Number(r.community.have)) ? Number(r.community.have) : null,
    want: r.community?.want != null && Number.isFinite(Number(r.community.want)) ? Number(r.community.want) : null,
  };
}

// ---------- каталожный номер «Мелодии» ----------
// На конвертах и в Discogs один и тот же номер пишут по-разному: С кириллицей или C латиницей, длинное тире
// или дефис, с пробелами и без (С60—12345-6, C60-12345-6, С60 12345 6). Пробуем несколько написаний.
const LAT2CYR: Record<string, string> = { A: 'А', B: 'В', E: 'Е', K: 'К', M: 'М', H: 'Н', O: 'О', P: 'Р', C: 'С', T: 'Т', X: 'Х', Y: 'У' };
const CYR2LAT: Record<string, string> = Object.fromEntries(Object.entries(LAT2CYR).map(([l, c]) => [c, l]));
/** Номер в общий вид: верхний регистр, любые тире → дефис, без пробелов вокруг дефиса. */
export const normCatno = (raw: string) => String(raw || '').trim().toUpperCase().replace(/ё/gi, 'Е')
  .replace(/[\u2010-\u2015\u2212]/g, '-').replace(/\s*-\s*/g, '-').replace(/\s+/g, ' ').slice(0, 60);
/** Написания для поиска — от вероятного к запасному, не больше трёх (каждое — запрос к Discogs). */
export function catnoVariants(raw: string): string[] {
  const b = normCatno(raw);
  if (!b) return [];
  const cyr = b.replace(/[ABEKMHOPCTXY]/g, ch => LAT2CYR[ch]);
  const lat = b.replace(/[АВЕКМНОРСТХУ]/g, ch => CYR2LAT[ch]);
  // как в Discogs у «Мелодии»: кириллица и длинное тире после серии (С60—12345-6)
  const discogsStyle = /^[А-Я0-9]+-/.test(cyr) ? cyr.replace('-', '—') : cyr;
  return [...new Set([discogsStyle, b, lat])].slice(0, 3);
}
const isMelodiya = (r: DiscogsResult) => /мелоди|melodi/i.test(r.label);

/** «Лейбл, номер» для карточки */
/** Страна по-русски → как на Discogs (там страны по-английски). */
const COUNTRY_EN: Record<string, string> = {
  'ссср': 'USSR', 'россия': 'Russia', 'рф': 'Russia', 'великобритания': 'UK', 'англия': 'UK', 'британия': 'UK', 'сша': 'US', 'америка': 'US',
  'германия': 'Germany', 'фрг': 'Germany', 'гдр': 'German Democratic Republic (GDR)', 'франция': 'France', 'италия': 'Italy', 'япония': 'Japan',
  'европа': 'Europe', 'канада': 'Canada', 'нидерланды': 'Netherlands', 'голландия': 'Netherlands', 'польша': 'Poland', 'чехословакия': 'Czechoslovakia',
  'чехия': 'Czech Republic', 'венгрия': 'Hungary', 'болгария': 'Bulgaria', 'югославия': 'Yugoslavia', 'испания': 'Spain', 'швеция': 'Sweden',
  'австралия': 'Australia', 'бразилия': 'Brazil', 'украина': 'Ukraine', 'латвия': 'Latvia', 'литва': 'Lithuania', 'эстония': 'Estonia',
  'бельгия': 'Belgium', 'австрия': 'Austria', 'швейцария': 'Switzerland', 'дания': 'Denmark', 'финляндия': 'Finland', 'норвегия': 'Norway',
  'греция': 'Greece', 'турция': 'Turkey', 'индия': 'India', 'аргентина': 'Argentina', 'мексика': 'Mexico', 'корея': 'South Korea', 'китай': 'China',
};
const COUNTRY_ALIAS: Record<string, string> = {
  usa: 'US', 'u.s.': 'US', 'u.s.a.': 'US', 'united states': 'US', 'united states of america': 'US', america: 'US',
  'united kingdom': 'UK', 'great britain': 'UK', england: 'UK', britain: 'UK', gb: 'UK', 'u.k.': 'UK',
  'soviet union': 'USSR', 'ussr': 'USSR', 'russian federation': 'Russia', 'west germany': 'Germany', 'east germany': 'German Democratic Republic (GDR)', gdr: 'German Democratic Republic (GDR)', holland: 'Netherlands',
};
export const countryEn = (c: unknown) => { const s = String(c ?? '').trim(); const k = s.toLowerCase(); return COUNTRY_EN[k] || COUNTRY_ALIAS[k] || s; };

/** Порядок изданий: ближе по году и та же страна — выше. Ничего не отсекается.
 *  Очки: разница в годах (неизвестный год — как 40 лет) + 5 за другую страну. */
export function rankResults(list: DiscogsResult[], year: number | null, country: string): DiscogsResult[] {
  const ctry = countryEn(country).toLowerCase();
  if (!year && !ctry) return list;
  const score = (r: DiscogsResult) => (year ? (r.year ? Math.min(40, Math.abs(r.year - year)) : 40) : 0)
    + (ctry && countryEn(r.country).toLowerCase() !== ctry ? 5 : 0);
  return list.map((r, i) => ({ r, i, s: score(r) })).sort((a, b) => a.s - b.s || a.i - b.i).map(x => x.r);
}

export const labelOf = (rel: Release) => {
  const l = rel.labels[0];
  return l ? `${l.name}${l.catno && l.catno.toLowerCase() !== 'none' ? ', ' + l.catno : ''}` : '';
};

export function createDiscogs(o: DiscogsOptions): DiscogsClient {
  const f = o.fetch || fetch;
  const now = o.now || Date.now;
  const sleep = o.sleep || (ms => new Promise(r => setTimeout(r, ms)));
  const spacing = o.spacingMs ?? 1100;
  const maxWait = o.maxWaitMs ?? 5000;
  const timeout = o.timeoutMs ?? 8000;
  let nextSlot = 0;
  const cache = new Map<string, { at: number; v: DiscogsResult[] }>();

  async function slot() {
    const t = now();
    const at = Math.max(t, nextSlot);
    if (at - t > maxWait) throw new HttpError(503, 'Discogs: слишком много запросов подряд. Попробуйте через минуту.');
    nextSlot = at + spacing;
    if (at > t) await sleep(at - t);
  }

  async function call(path: string, notFoundMessage?: string): Promise<any> {
    if (!o.token) throw new HttpError(503, 'Discogs не подключён: на сервере не задан токен DISCOGS_TOKEN');
    for (let attempt = 0; ; attempt++) {
      await slot();
      let res: Response;
      try {
        res = await f(o.api + path, {
          headers: { Authorization: `Discogs token=${o.token}`, 'User-Agent': UA, Accept: 'application/json' },
          signal: AbortSignal.timeout(timeout),
        });
      } catch (e) {
        const name = (e as Error)?.name;
        if (name === 'TimeoutError' || name === 'AbortError') throw new HttpError(504, `Discogs не ответил за ${Math.round(timeout / 1000)} секунд. Попробуйте ещё раз.`);
        throw new HttpError(502, 'Нет связи с Discogs. Попробуйте ещё раз.');
      }
      if (res.status === 429) {
        const ra = Number(res.headers.get('retry-after'));
        const wait = Number.isFinite(ra) && ra > 0 ? ra * 1000 : 3000;
        await res.body?.cancel().catch(() => undefined);
        if (attempt === 0 && wait <= 10000) { nextSlot = Math.max(nextSlot, now() + wait); continue; }
        throw new HttpError(503, `Discogs просит подождать${Number.isFinite(ra) && ra > 0 ? ` ${Math.ceil(ra)} с` : ''}. Попробуйте чуть позже.`);
      }
      if (res.status === 404 && notFoundMessage) { await res.body?.cancel().catch(() => undefined); throw new HttpError(404, notFoundMessage); }
      if (res.status === 401 || res.status === 403) { await res.body?.cancel().catch(() => undefined); throw new HttpError(502, 'Discogs отклонил токен: проверьте DISCOGS_TOKEN'); }
      if (!res.ok) { await res.body?.cancel().catch(() => undefined); throw new HttpError(502, `Discogs ответил ошибкой ${res.status}. Попробуйте позже.`); }
      try { return await res.json(); } catch { throw new HttpError(502, 'Discogs прислал непонятный ответ'); }
    }
  }

  const cached = async (key: string, fn: () => Promise<DiscogsResult[]>) => {
    const c = cache.get(key);
    if (c && now() - c.at < 3600e3) return c.v;
    const v = await fn();
    cache.set(key, { at: now(), v });
    if (cache.size > 300) cache.delete(cache.keys().next().value as string);
    return v;
  };

  return {
    enabled: () => Boolean(o.token),
    search({ artist = '', album = '', year = null, country = '', q = '' }) {
      const ctry = countryEn(country);
      return cached(JSON.stringify([artist, album, year, ctry, q]), async () => {
        const base = { type: 'release', format: 'Vinyl', per_page: '50' };
        const exact: Record<string, string> = { ...base };
        if (artist) exact.artist = artist;
        if (album) exact.release_title = album;
        const seen = new Map<number, DiscogsResult>();
        const add = (data: any) => { for (const r of data.results || []) if (!seen.has(Number(r.id))) seen.set(Number(r.id), pickResult(r)); };
        if (q) add(await call('/database/search?' + new URLSearchParams({ ...base, q })));
        else {
          // издания с годом и страной из формы ищем отдельно: среди первых 50 общих их может не оказаться
          if (year || ctry) {
            const f: Record<string, string> = { ...exact };
            if (year) f.year = String(year);
            if (ctry) f.country = ctry;
            add(await call('/database/search?' + new URLSearchParams(f)));
            if (year && ctry && seen.size < 3) add(await call('/database/search?' + new URLSearchParams({ ...exact, year: String(year) })));
          }
          add(await call('/database/search?' + new URLSearchParams(exact)));
          // точно по полям ничего — общим запросом (опечатки, транслит)
          if (!seen.size) add(await call('/database/search?' + new URLSearchParams({ ...base, q: `${artist} ${album}`.trim() })));
        }
        return rankResults([...seen.values()], year, ctry).slice(0, 16);
      });
    },
    searchCatno(catno: string) {
      const vs = catnoVariants(catno);
      return cached('cat:' + vs.join('|'), async () => {
        const seen = new Map<number, DiscogsResult>();
        const add = (data: any) => { for (const r of data.results || []) if (!seen.has(Number(r.id))) seen.set(Number(r.id), pickResult(r)); };
        for (const v of vs) {
          add(await call('/database/search?' + new URLSearchParams({ type: 'release', format: 'Vinyl', catno: v, per_page: '50' })));
          if (seen.size) break;
        }
        // по номеру ничего — общим поиском (номер мог быть записан в Discogs совсем иначе)
        if (!seen.size && vs[0]) add(await call('/database/search?' + new URLSearchParams({ type: 'release', format: 'Vinyl', q: normCatno(catno), per_page: '50' })));
        // «Мелодия» — вперёд, остальные (переиздания, другие лейблы с похожим номером) — следом
        return [...seen.values()].map((r, i) => ({ r, i })).sort((a, b) => Number(isMelodiya(b.r)) - Number(isMelodiya(a.r)) || a.i - b.i).map(x => x.r).slice(0, 16);
      });
    },
    searchBarcode(code: string) {
      const digits = String(code).replace(/\D/g, '');
      return cached('bc:' + digits, async () => {
        // как есть, без ведущих нулей (EAN-13 из UPC-A) и с нулём (UPC-A, записанный как EAN-13)
        const variants = [...new Set([digits, digits.replace(/^0+/, ''), digits.length === 12 ? '0' + digits : ''].filter(Boolean))];
        const seen = new Map<number, DiscogsResult>();
        for (const v of variants) {
          const data = await call('/database/search?' + new URLSearchParams({ type: 'release', barcode: v, per_page: '25' }));
          for (const r of data.results || []) if (!seen.has(Number(r.id))) seen.set(Number(r.id), pickResult(r));
          if (seen.size) break;
        }
        // винил вперёд: по одному штрихкоду бывают и CD, и кассета того же альбома
        const vinyl = (r: DiscogsResult) => (/vinyl/i.test(r.format) ? 0 : 1);
        return [...seen.values()].map((r, i) => ({ r, i })).sort((a, b) => vinyl(a.r) - vinyl(b.r) || a.i - b.i).map(x => x.r).slice(0, 12);
      });
    },
    async release(id: number) {
      if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, 'Неверный номер релиза Discogs');
      return trimRelease(await call(`/releases/${id}`, 'Релиз не найден на Discogs'), new Date(now()).toISOString());
    },
  };
}
