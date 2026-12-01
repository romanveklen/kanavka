// Демо-стенд витрины для сквозных проверок и снимков экрана: свой Discogs и iTunes (релиз на две стороны
// с фрагментами), локальный сервер склада и витрины, 12 пластинок, контакты магазина.
import http from 'node:http';
import { spawnServer, waitFor, tmpDir, Client, type Spawned } from './helpers.js';

const TRACKS = [
  ['A1', 'Blue Hour', '4:12'], ['A2', 'Side Street', '3:48'], ['A3', 'Northern Lights', '5:20'], ['A4', 'Velvet', '2:58'],
  ['B1', 'Morning Train', '4:40'], ['B2', 'Paper Moon', '3:15'], ['B3', 'Long Way Home', '6:05'], ['B4', 'Coda', '1:59'],
];
const RELEASE = {
  id: 777, uri: 'https://www.discogs.com/release/777', title: 'Night Drive', year: 1979, country: 'UK', released: '1979-05-01',
  artists: [{ name: 'The Grooves' }], labels: [{ name: 'Demo Records', catno: 'DR 1001' }],
  formats: [{ name: 'Vinyl', qty: '1', descriptions: ['LP', 'Album'] }], genres: ['Jazz'], styles: ['Soul-Jazz'],
  identifiers: [{ type: 'Barcode', value: '5012345678900' }],
  tracklist: TRACKS.map(([position, title, duration]) => ({ position, title, duration, type_: 'track' })),
  images: [], lowest_price: 20, num_for_sale: 3,
};

function listen(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = http.createServer(handler);
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => {
    const port = (srv.address() as { port: number }).port;
    resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise(r => srv.close(() => r())) });
  }));
}

export interface ShopDemo { srv: Spawned; shop: string; staff: Client; max: { messages: { chat: string; text: string }[] }; close: () => Promise<void> }

export async function startShopDemo(extraEnv: Record<string, string> = {}): Promise<ShopDemo> {
  const json = (res: http.ServerResponse, v: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
  const discogs = await listen((req, res) => {
    const u = new URL(req.url!, 'http://x');
    if (u.pathname === '/releases/777') return json(res, RELEASE);
    if (u.pathname === '/database/search') return json(res, { results: [] });
    json(res, { message: 'not found' }, 404);
  });
  const songs = TRACKS.map(([, t, d], i) => ({
    wrapperType: 'track', kind: 'song', collectionId: 7770, trackName: t, trackNumber: i + 1, discNumber: 1,
    trackTimeMillis: (Number(d.split(':')[0]) * 60 + Number(d.split(':')[1])) * 1000, previewUrl: `https://audio.example/preview/${i + 1}.m4a`,
  }));
  const collection = { wrapperType: 'collection', collectionId: 7770, collectionName: 'Night Drive', artistName: 'The Grooves', collectionViewUrl: 'https://music.apple.com/album/7770' };
  const itunes = await listen((req, res) => {
    const u = new URL(req.url!, 'http://x');
    if (u.pathname === '/lookup' && (u.searchParams.get('upc') === '5012345678900' || u.searchParams.get('id') === '7770')) return json(res, { resultCount: 9, results: [collection, ...songs] });
    json(res, { resultCount: 0, results: [] });
  });
  // подставной MAX Bot API: запоминает сообщения
  const max = { messages: [] as { chat: string; text: string }[] };
  const maxSrv = await listen((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const u = new URL(req.url!, 'http://x');
      if (req.method === 'POST' && u.pathname === '/messages' && req.headers.authorization === 'max-test-token') {
        try { max.messages.push({ chat: u.searchParams.get('chat_id') || '', text: JSON.parse(body).text }); } catch { /* */ }
        return json(res, { message: { body: { mid: 'm1' } } });
      }
      json(res, { code: 'verify.token', message: 'Invalid access_token' }, 401);
    });
  });
  const shopPort = 30000 + Math.floor(Math.random() * 20000) + 11;
  const srv = spawnServer({
    DATA_DIR: tmpDir(), ADMIN_LOGIN: 'roman', ADMIN_PASSWORD: 'secret123', ADMIN_NAME: 'Роман', COOKIE_SECURE: '0',
    DISCOGS_API: discogs.url, DISCOGS_TOKEN: 'demo', ITUNES_API: itunes.url, SHOP_PORT: String(shopPort),
    MAX_API: maxSrv.url, MAX_BOT_TOKEN: 'max-test-token', MAX_CHAT_ID: '-70000001', APP_URL: 'https://sklad.kanavka.store',
    ...extraEnv,
  });
  await waitFor(async () => (await fetch(srv.base + '/healthz')).status === 200, { timeout: 15000 });
  const staff = new Client(srv.base); await staff.login('roman');
  const add = async (b: Record<string, unknown>) => {
    const r = await staff.post('/api/records', { condition: 'VG+/VG', ...b });
    if (r.status !== 200) throw new Error(JSON.stringify(r.data));
    return r.data;
  };
  const night = await add({ artist: 'The Grooves', album: 'Night Drive', year: 1979, country: 'Великобритания', price: 3400, qty: 2, genre: 'Jazz', style: 'Soul-Jazz', media: 'LP', condition: 'NM/VG+', barcodes: '5012345678900' });
  await staff.post(`/api/records/${night.id}/discogs`, { releaseId: 777 });
  const demo: [string, string, number, string, string, string, string][] = [
    ['Аквариум', 'Радио Африка', 2500, 'Rock', 'VG+/VG+', 'LP', 'New Wave'], ['Кино', 'Группа крови', 4200, 'Rock', 'NM/NM', 'LP', 'Post-Punk, New Wave'],
    ['Miles Davis', 'Kind of Blue', 5600, 'Jazz', 'VG/VG', 'LP', 'Modal'], ['Pink Floyd', 'The Wall', 7800, 'Rock', 'VG+/VG', '2LP', 'Prog Rock'],
    ['Daft Punk', 'Discovery', 6900, 'Electronic', 'M/M', '2LP', 'House, Disco'], ['Алла Пугачёва', 'Зеркало души', 900, 'Pop', 'VG/G+', '2LP', 'Ballad'],
    ['Kraftwerk', 'Computer World', 3900, 'Electronic', 'VG+/VG+', 'LP', 'Synth-pop, Electro'], ['Nina Simone', 'Pastel Blues', 3100, 'Jazz', 'VG/VG+', 'LP', 'Soul-Jazz'],
    ['Zemfira', 'Земфира', 3500, 'Rock', 'NM/NM', 'LP', 'Alternative Rock'], ['Boards of Canada', 'Music Has the Right to Children', 8900, 'Electronic', 'NM/VG+', '2LP', 'IDM, Downtempo'],
    ['ДДТ', 'Актриса весна', 1800, 'Рок', 'VG/VG', 'LP', 'Alternative Rock'],
    ['Иннокентий Смоктуновский', 'Стихи Пушкина', 500, 'Non-Music', 'VG/VG', 'LP', 'Poetry'],
  ];
  for (const [artist, album, price, genre, condition, media, style] of demo) await add({ artist, album, price, genre, style, condition, media, year: 1970 + (price % 40) });
  // в демо по 1–3 пластинки на жанр: порог «Others» снят, чтобы жанры были видны (Non-Music — всё равно в «Others»)
  await staff.post('/api/shop-settings', { telegram: 'kanavka_store', phone: '+7 900 123-45-67', address: 'Томск, пр. Ленина, 1', hours: 'Каждый день 12–20', others_min: '0' });
  return {
    srv, shop: `http://127.0.0.1:${shopPort}`, staff, max,
    close: async () => { await srv.stop(); await discogs.close(); await itunes.close(); await maxSrv.close(); },
  };
}

/** Фрагменты iTunes в браузере: вместо настоящего CDN — секунда тишины (WAV). */
export function silentWav(seconds = 2): Buffer {
  const rate = 8000, n = rate * seconds, b = Buffer.alloc(44 + n);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write('data', 36); b.writeUInt32LE(n, 40); b.fill(128, 44);
  return b;
}
