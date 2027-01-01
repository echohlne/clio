// 只读 HTTP：静态页面 + 三个接口。不写任何文件，不向外发任何请求。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleSession } from './session.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

export function startServer({ providers, roots, port, host }) {
  const UI = fs.readFileSync(path.join(here, 'ui.html'), 'utf8');
  const usable = providers.filter((p) => p.implemented !== false);
  const entriesOf = (p) => { const dir = roots.get(p.id); return p.available(dir) ? p.list(dir) : []; };

  const describeProviders = () => providers.map((p) => {
    const dir = roots.get(p.id);
    const exists = p.available(dir);
    const on = p.implemented !== false;
    return { id: p.id, label: p.label, root: dir, implemented: on, available: exists, sessions: on && exists ? p.list(dir).length : 0, note: p.note ?? null };
  });

  function send(res, code, body, type = 'application/json; charset=utf-8') {
    const buf = Buffer.from(body);
    res.writeHead(code, { 'content-type': type, 'content-length': buf.length, 'cache-control': 'no-store' });
    res.end(buf);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      if (u.pathname === '/' || u.pathname === '/index.html') return send(res, 200, UI, 'text/html; charset=utf-8');
      if (u.pathname === '/api/providers') return send(res, 200, JSON.stringify({ providers: describeProviders() }));
      if (u.pathname === '/api/sessions') {
        const t0 = Date.now();
        const sessions = [];
        const errors = [];
        for (const p of usable) {
          for (const e of entriesOf(p)) {
            try { sessions.push(assembleSession(await p.load(e))); }
            catch (err) { errors.push({ source: p.id, file: e.file, error: String(err?.message || err) }); }
          }
        }
        sessions.sort((a, b) => (b.summary.start ?? 0) - (a.summary.start ?? 0));
        return send(res, 200, JSON.stringify({
          root: roots.get(usable[0]?.id) ?? null,
          home: os.homedir(),
          ms: Date.now() - t0,
          providers: describeProviders(),
          errors,
          sessions: sessions.map((s) => s.summary),
        }));
      }
      if (u.pathname === '/api/session') {
        const id = u.searchParams.get('id');
        const source = u.searchParams.get('source');
        for (const p of usable) {
          if (source && p.id !== source) continue;
          const e = entriesOf(p).find((x) => x.id === id);
          if (!e) continue;
          return send(res, 200, JSON.stringify(assembleSession(await p.load(e))));
        }
        return send(res, 404, JSON.stringify({ error: 'session not found' }));
      }
      send(res, 404, JSON.stringify({ error: 'not found' }));
    } catch (e) {
      send(res, 500, JSON.stringify({ error: String(e?.stack || e) }));
    }
  });

  server.listen(port, host, () => {
    console.log(`clio  http://${host}:${port}`);
    for (const p of providers) console.log(`${p.id.padEnd(7)} ${roots.get(p.id)}${p.implemented === false ? '  （未实现）' : ''}`);
  });
  return server;
}
