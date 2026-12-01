// Каталог на телефоне: копия всех карточек в IndexedDB. Поиск, фильтры, ящики, сканер по наклейке
// работают мгновенно и без сети. С сервера приходят только изменения с прошлой синхронизации.
import { api } from './api.js';
import type { CatRec } from '../../shared/catalog.js';

export interface Rec extends CatRec {
  owner: 'KN' | 'SD'; notes: string; country: string; condition: string; cover: string | null; thumb: string | null;
  updated_ms: number;
  moved_to?: string;
}

const DB = 'kanavka2', STORE = 'records', META = 'meta';
let db: IDBDatabase | null = null;
const mem = new Map<string, Rec>();
let syncedNow = 0;
let epoch = '';
let boxesVer = '';
// версия заказов с сайта: изменилась — экран «Заказы» и значок на вкладке перечитываются
let ordersVer = '';
const orderSubs: (() => void)[] = [];
export const onOrders = (fn: () => void) => { orderSubs.push(fn); };
let names = new Map<string, string>();
/** типы ящиков, заданные вручную (Мелодия, Зарубежные, Оценка); остальные — по содержимому */
let kinds = new Map<string, string>();
let owner = '';
let syncing: Promise<boolean> | null = null;
const subs = new Set<() => void>();

function openDb(): Promise<IDBDatabase | null> {
  return new Promise(resolve => {
    try {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE, { keyPath: 'id' });
        if (!d.objectStoreNames.contains(META)) d.createObjectStore(META);
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => resolve(null);
      r.onblocked = () => resolve(null);
    } catch { resolve(null); }
  });
}
const req = <T>(r: IDBRequest<T>) => new Promise<T>((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

/** Загрузить сохранённую копию. login — чья это копия (другой сотрудник на том же телефоне получит свою). */
export async function loadLocal(login: string) {
  owner = login;
  db = db || (await openDb());
  if (!db) return;
  try {
    const tx = db.transaction([STORE, META], 'readonly');
    const [rows, now, who, ep, bv, bn, bk] = await Promise.all([
      req(tx.objectStore(STORE).getAll() as IDBRequest<Rec[]>),
      req(tx.objectStore(META).get('now') as IDBRequest<number | undefined>),
      req(tx.objectStore(META).get('login') as IDBRequest<string | undefined>),
      req(tx.objectStore(META).get('epoch') as IDBRequest<string | undefined>),
      req(tx.objectStore(META).get('boxesVer') as IDBRequest<string | undefined>),
      req(tx.objectStore(META).get('boxNames') as IDBRequest<[string, string][] | undefined>),
      req(tx.objectStore(META).get('boxKinds') as IDBRequest<[string, string][] | undefined>),
    ]);
    if (who && who !== login) { await clearLocal(); return; }
    mem.clear();
    for (const r of rows) mem.set(r.id, r);
    syncedNow = now || 0;
    // копия из версии без типов ящиков — перечитать ящики при синхронизации
    epoch = ep || ''; boxesVer = bk ? bv || '' : ''; names = new Map(bn || []); kinds = new Map(bk || []);
  } catch { /* копия повреждена — загрузим заново */ syncedNow = 0; }
}

async function saveLocal(rows: Rec[], full: boolean, now: number) {
  if (!db) return;
  try {
    const tx = db.transaction([STORE, META], 'readwrite');
    const st = tx.objectStore(STORE);
    if (full) st.clear();
    for (const r of rows) st.put(r);
    tx.objectStore(META).put(now, 'now');
    tx.objectStore(META).put(owner, 'login');
    tx.objectStore(META).put(epoch, 'epoch');
    tx.objectStore(META).put(boxesVer, 'boxesVer');
    tx.objectStore(META).put([...names], 'boxNames');
    tx.objectStore(META).put([...kinds], 'boxKinds');
    await new Promise<void>((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
  } catch { /* место закончилось — работаем с копией в памяти */ }
}

export async function clearLocal() {
  mem.clear(); syncedNow = 0; epoch = ''; boxesVer = ''; names = new Map(); kinds = new Map();
  if (!db) return;
  try {
    const tx = db.transaction([STORE, META], 'readwrite');
    tx.objectStore(STORE).clear(); tx.objectStore(META).clear();
  } catch { /* ignore */ }
}

/** Синхронизация с сервером; true — что-то изменилось. */
export function sync(): Promise<boolean> {
  if (syncing) return syncing;
  syncing = (async () => {
    try {
      const q = new URLSearchParams({ since: String(mem.size ? syncedNow : 0), epoch, boxes: boxesVer });
      const r = await api<{ now: number; full: boolean; records: Rec[]; epoch?: string; boxesVer?: string; ordersVer?: string; boxes?: { box: string; name: string; kind?: string }[] }>('/catalog?' + q, { retry: false });
      if (r.ordersVer != null && r.ordersVer !== ordersVer) { ordersVer = r.ordersVer; orderSubs.forEach(f => f()); }
      let changed = r.full;
      epoch = r.epoch || '';
      if (r.boxes) { names = new Map(r.boxes.map(b => [b.box, b.name])); kinds = new Map(r.boxes.filter(b => b.kind).map(b => [b.box, b.kind!])); boxesVer = r.boxesVer || ''; changed = true; }
      if (r.full) mem.clear();
      for (const x of r.records) {
        const cur = mem.get(x.id);
        if (!cur || cur.updated_ms !== x.updated_ms || cur.qty !== x.qty) changed = true;
        mem.set(x.id, x);
      }
      syncedNow = r.now;
      await saveLocal(r.full ? [...mem.values()] : r.records, r.full, r.now);
      if (changed) subs.forEach(f => f());
      return changed;
    } finally { syncing = null; }
  })();
  return syncing;
}

/** Положить в каталог карточку из ответа сервера (после продажи, правки) — не дожидаясь синхронизации. */
export function put(r: Rec | null | undefined) {
  if (!r || !r.id) return;
  mem.set(r.id, r);
  saveLocal([r], false, syncedNow).catch(() => undefined);
  subs.forEach(f => f());
}

/** Названия ящиков и ящики, заведённые без пластинок. */
export const boxNames = () => names;
/** После правки ящиков — перечитать названия при ближайшей синхронизации. */
export const boxKindsSet = () => kinds;
export function setBoxNames(list: { box: string; name: string; kind?: string }[]) {
  names = new Map(list.map(b => [b.box, b.name])); kinds = new Map(list.filter(b => b.kind).map(b => [b.box, b.kind!])); boxesVer = '';
  saveLocal([], false, syncedNow).catch(() => undefined);
  subs.forEach(f => f());
}

export const all = () => [...mem.values()];
export const get = (id: string) => mem.get(id) || null;
export const size = () => mem.size;
export const ready = () => syncedNow > 0 || mem.size > 0;
export const lastSync = () => syncedNow;
export const onChange = (f: () => void) => { subs.add(f); return () => subs.delete(f); };
