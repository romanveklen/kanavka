// Подставное Object Storage (S3 API): PUT/GET/DELETE объекта и список ListObjectsV2. Проверяет IAM-токен.
import http from 'node:http';

export function startS3(token: string) {
  const objects = new Map<string, { body: Buffer; modified: string }>();
  const hits: string[] = [];
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    hits.push(`${req.method} ${url.pathname}${url.search}`);
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(403); return res.end('<Error><Code>AccessDenied</Code></Error>'); }
    const [, bucket, ...rest] = url.pathname.split('/');
    const key = rest.map(decodeURIComponent).join('/');
    if (bucket !== 'kanavka-backup') { res.writeHead(404); return res.end('<Error><Code>NoSuchBucket</Code></Error>'); }
    if (req.method === 'GET' && !key) {
      const prefix = url.searchParams.get('prefix') || '';
      const list = [...objects.entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b));
      res.writeHead(200, { 'content-type': 'application/xml' });
      return res.end(`<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>${list.map(([k, v]) =>
        `<Contents><Key>${k.replace(/&/g, '&amp;')}</Key><Size>${v.body.length}</Size><LastModified>${v.modified}</LastModified></Contents>`).join('')}</ListBucketResult>`);
    }
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => { objects.set(key, { body: Buffer.concat(chunks), modified: new Date().toISOString() }); res.writeHead(200); res.end(); });
      return;
    }
    if (req.method === 'GET') {
      const o = objects.get(key);
      if (!o) { res.writeHead(404); return res.end('<Error><Code>NoSuchKey</Code></Error>'); }
      res.writeHead(200); return res.end(o.body);
    }
    if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204); return res.end(); }
    res.writeHead(405); res.end();
  });
  return new Promise<{ url: string; objects: typeof objects; hits: string[]; close: () => Promise<void> }>(r => srv.listen(0, '127.0.0.1', () => {
    const a = srv.address() as { port: number };
    r({ url: `http://127.0.0.1:${a.port}`, objects, hits, close: () => new Promise<void>(res => { srv.closeAllConnections(); srv.close(() => res()); }) });
  }));
}
