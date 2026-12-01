// Подставной iTunes Search API: альбом Björk — Debut по штрихкоду и по названию.
import http from 'node:http';

const SONGS = [
  ['Human Behaviour', 1, 252000], ['Crying', 2, 289000], ['Venus as a Boy', 3, 281000], ['There\'s More to Life Than This (Recorded Live at the Milk Bar Toilets)', 4, 199000],
].map(([t, n, ms]) => ({ wrapperType: 'track', kind: 'song', collectionId: 900, trackName: t, trackNumber: n, discNumber: 1, trackTimeMillis: ms, previewUrl: `https://audio.example/preview/${n}.m4a` }));
const COLLECTION = { wrapperType: 'collection', collectionId: 900, collectionName: 'Debut', artistName: 'Björk', collectionViewUrl: 'https://music.apple.com/album/debut/900' };

export interface ItunesMockState { hits: { path: string; q: Record<string, string> }[] }

export function startItunesMock(): Promise<{ url: string; state: ItunesMockState; close: () => Promise<void> }> {
  const state: ItunesMockState = { hits: [] };
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    const q = Object.fromEntries(url.searchParams);
    state.hits.push({ path: url.pathname, q });
    const send = (results: unknown[]) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ resultCount: results.length, results })); };
    if (url.pathname === '/lookup' && q.upc) return send(q.upc === '5016958997021' && q.country === 'US' ? [COLLECTION, ...SONGS] : []);
    if (url.pathname === '/lookup' && q.id === '900') return send([COLLECTION, ...SONGS]);
    if (url.pathname === '/search') {
      const term = (q.term || '').toLowerCase();
      return send(term.includes('pet sounds') ? [{ wrapperType: 'collection', collectionId: 901, collectionName: 'Pet Sounds Sessions', artistName: 'Someone Else' }]
        : term.includes('debut') ? [COLLECTION] : []);
    }
    res.writeHead(404); res.end('{}');
  });
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => {
    const port = (srv.address() as { port: number }).port;
    resolve({ url: `http://127.0.0.1:${port}`, state, close: () => new Promise(r => srv.close(() => r())) });
  }));
}
