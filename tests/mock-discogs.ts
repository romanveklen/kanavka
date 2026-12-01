// Подставной Discogs для тестов: поиск по штрихкоду и названию, релизы, 429, зависание, задержка.
import http from 'node:http';
import type { Socket } from 'node:net';

export const RELEASES: Record<string, any> = {
  222: {
    id: 222, uri: 'https://www.discogs.com/release/222', title: 'Debut', year: 1993, country: 'UK', released: '1993-07-05',
    artists: [{ name: 'Björk' }], labels: [{ name: 'One Little Indian', catno: 'TPLP 31' }],
    formats: [{ name: 'Vinyl', qty: '1', descriptions: ['LP', 'Album'] }], genres: ['Electronic'], styles: ['Downtempo', 'Trip Hop'],
    identifiers: [{ type: 'Barcode', value: '5 016958 997021' }, { type: 'Matrix / Runout', value: 'X' }],
    tracklist: [{ position: 'A1', title: 'Human Behaviour', duration: '4:12', type_: 'track' }],
    images: [{ type: 'primary', uri: 'https://i.discogs.com/full.jpg', uri150: 'https://i.discogs.com/150.jpg' }],
    lowest_price: 25.5, num_for_sale: 12, community: { have: 1500, want: 900, rating: { average: 4.5, count: 100 } },
  },
  333: { id: 333, title: 'Bare', artists: [{ name: 'Nobody (2)' }] },   // без картинок, лейблов и штрихкодов
  444: {
    id: 444, uri: 'https://www.discogs.com/release/444', title: 'Pet Sounds', year: 1966, country: 'US', artists: [{ name: 'The Beach Boys' }],
    labels: [{ name: 'Capitol', catno: 'T 2458' }], formats: [{ name: 'Vinyl' }], genres: ['Rock'], styles: ['Pop Rock'],
    identifiers: [{ type: 'Barcode', value: '0724384260910' }], images: [],
  },
};
// «Мелодия»: в Discogs номер записан кириллицей с длинным тире — поиск по catno совпадает только точно
RELEASES[555] = {
  id: 555, uri: 'https://www.discogs.com/release/555', title: 'Поёт Муслим Магомаев', year: 1972, country: 'USSR',
  artists: [{ name: 'Муслим Магомаев' }], labels: [{ name: 'Мелодия', catno: 'С60—12345-6' }],
  formats: [{ name: 'Vinyl', qty: '1', descriptions: ['LP', 'Album', 'Mono'] }], genres: ['Pop'], styles: ['Vocal', 'Ballad'],
  identifiers: [], tracklist: [{ position: 'A1', title: 'Свадьба', duration: '3:10', type_: 'track' }, { position: 'B1', title: 'Королева красоты', duration: '2:58', type_: 'track' }],
  images: [{ type: 'primary', uri: 'https://i.discogs.com/m555.jpg', uri150: 'https://i.discogs.com/m555s.jpg' }],
  lowest_price: 3.2, num_for_sale: 41, community: { have: 310, want: 12 },
};
RELEASES[556] = {
  id: 556, uri: 'https://www.discogs.com/release/556', title: 'Поёт Муслим Магомаев', year: 1980, country: 'USSR',
  artists: [{ name: 'Муслим Магомаев' }], labels: [{ name: 'Мелодия', catno: 'С60—12345-6' }],
  formats: [{ name: 'Vinyl', qty: '1', descriptions: ['LP', 'Album', 'Reissue'] }], genres: ['Pop'], styles: ['Vocal'], identifiers: [], tracklist: [], images: [],
  lowest_price: 1.5, num_for_sale: 70, community: { have: 120, want: 3 },
};
export const BY_CATNO: Record<string, any[]> = {
  'С60—12345-6': [
    { id: 556, title: 'Муслим Магомаев - Поёт Муслим Магомаев', year: '1980', country: 'USSR', label: ['Мелодия'], catno: 'С60—12345-6', format: ['Vinyl', 'LP', 'Reissue'], community: { have: 120, want: 3 } },
    { id: 555, title: 'Муслим Магомаев - Поёт Муслим Магомаев', year: '1972', country: 'USSR', label: ['Мелодия'], catno: 'С60—12345-6', format: ['Vinyl', 'LP'], thumb: 'https://i.discogs.com/m555s.jpg', community: { have: 310, want: 12 } },
  ],
  'C60-99999': [{ id: 444, title: 'Other - Not Melodiya', year: '1990', country: 'US', label: ['Capitol'], catno: 'C60-99999', format: ['Vinyl'] }],
  '33Д—00777-78': [{ id: 555, title: 'Муслим Магомаев - Поёт Муслим Магомаев', year: '1972', country: 'USSR', label: ['Мелодия'], catno: '33Д—00777-78', format: ['Vinyl', 'LP'] }],
};
const BY_BARCODE: Record<string, any[]> = {
  '5016958997021': [{ id: 2220, title: 'Björk - Debut', year: '1993', country: 'UK', label: ['One Little Indian'], catno: 'TPLCD 31', format: ['CD', 'Album'] },
    { id: 222, title: 'Björk - Debut', year: '1993', country: 'UK', label: ['One Little Indian'], catno: 'TPLP 31', format: ['Vinyl', 'LP'], thumb: 'https://i.discogs.com/150.jpg' }],
  '0724384260910': [{ id: 444, title: 'The Beach Boys - Pet Sounds', year: '1966', country: 'US', label: ['Capitol'], catno: 'T 2458', format: ['Vinyl'] }],
};

export interface MockState { hits: { t: number; path: string; q: Record<string, string>; auth: string }[]; mode: { hang?: (u: URL) => boolean; r429?: number; retryAfter?: string; delay?: (u: URL) => number; status?: number }; sockets: Set<Socket> }

export function startMock(): Promise<{ url: string; state: MockState; close: () => Promise<void> }> {
  const state: MockState = { hits: [], mode: {}, sockets: new Set() };
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    state.hits.push({ t: Date.now(), path: url.pathname, q: Object.fromEntries(url.searchParams), auth: String(req.headers.authorization || '') });
    const send = (code: number, body: unknown, headers: Record<string, string> = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
    const m = state.mode;
    if (m.hang && m.hang(url)) return;                       // не отвечаем вообще
    if (m.r429 && m.r429 > 0) { m.r429--; return send(429, { message: 'You are making requests too quickly.' }, { 'retry-after': m.retryAfter ?? '2' }); }
    if (m.status) return send(m.status, { message: 'error' });
    const reply = () => {
      if (url.pathname === '/database/search') {
        const bc = url.searchParams.get('barcode');
        if (bc) return send(200, { results: BY_BARCODE[bc] || [] });
        const cn = url.searchParams.get('catno');
        if (cn != null) return send(200, { results: BY_CATNO[cn] || [] });
        const q = url.searchParams.get('q') || url.searchParams.get('release_title') || '';
        return send(200, { results: [{ id: 222, title: 'Björk - Debut ' + q, year: '1993', format: ['Vinyl'] }, { id: 444, title: 'Pet Sounds', year: '1966', format: ['Vinyl'] }] });
      }
      const rm = /^\/releases\/(\d+)$/.exec(url.pathname);
      if (rm) return RELEASES[rm[1]] ? send(200, RELEASES[rm[1]]) : send(404, { message: 'Release not found.' });
      send(404, { message: 'nope' });
    };
    const delay = m.delay ? m.delay(url) : 0;
    if (delay) setTimeout(reply, delay); else reply();
  });
  srv.on('connection', s => { state.sockets.add(s); s.on('close', () => state.sockets.delete(s)); });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => {
    const a = srv.address() as { port: number };
    r({ url: `http://127.0.0.1:${a.port}`, state, close: () => new Promise<void>(res => { for (const s of state.sockets) s.destroy(); srv.close(() => res()); }) });
  }));
}
