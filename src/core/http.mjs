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

  // 摘要索引：`来源\0文件` -> { fp, summary }。fp 是 provider 给的文件指纹（大小 + 修改时间）。
  // 列表只要摘要：指纹没变就直接复用，不解析也不组装；变了才重算这一个会话。索引只在内存里，不落盘。
  const index = new Map();

  // 内容搜索要整库扫原文，代价随数据量线性增长，所以结果按查询词缓存；
  // 只要有会话文件变了（列表接口重算过摘要），缓存就整体作废。
  const searchCache = new Map();

  async function summarize(p, entry, key) {
    const fp = p.fingerprint ? p.fingerprint(entry) : null;
    const hit = fp == null ? null : index.get(key);
    if (hit && hit.fp === fp) return hit.summary;
    const summary = assembleSession(await p.load(entry)).summary;
    if (fp != null) index.set(key, { fp, summary });
    return summary;
  }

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

  const findEntry = (id, source) => {
    for (const p of usable) {
      if (source && p.id !== source) continue;
      const e = entriesOf(p).find((x) => x.id === id);
      if (e) return { p, e };
    }
    return null;
  };

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      if (u.pathname === '/' || u.pathname === '/index.html') return send(res, 200, UI, 'text/html; charset=utf-8');
      if (u.pathname === '/api/providers') return send(res, 200, JSON.stringify({ providers: describeProviders() }));
      if (u.pathname === '/api/sessions') {
        const t0 = Date.now();
        const sessions = [];
        const errors = [];
        const seen = new Set();
        let reused = 0;
        for (const p of usable) {
          for (const e of entriesOf(p)) {
            const key = `${p.id}\0${e.file}`;
            seen.add(key);
            try {
              const before = index.get(key);
              sessions.push(await summarize(p, e, key));
              if (before && index.get(key) === before) reused++;
            }
            catch (err) { errors.push({ source: p.id, file: e.file, error: String(err?.message || err) }); }
          }
        }
        for (const k of [...index.keys()]) if (!seen.has(k)) index.delete(k); // 会话文件没了就丢掉
        if (reused !== sessions.length) searchCache.clear(); // 有会话重算过，说明文件变了
        sessions.sort((a, b) => (b.start ?? 0) - (a.start ?? 0));
        return send(res, 200, JSON.stringify({
          root: roots.get(usable[0]?.id) ?? null,
          home: os.homedir(),
          ms: Date.now() - t0,
          reused,
          providers: describeProviders(),
          errors,
          sessions,
        }));
      }
      if (u.pathname === '/api/search') {
        const q = (u.searchParams.get('q') || '').trim();
        if (q.length < 2) return send(res, 400, JSON.stringify({ error: '查询词至少 2 个字符' }));
        const t0 = Date.now();
        const key = q.toLowerCase();
        const hit = searchCache.get(key);
        if (hit) return send(res, 200, JSON.stringify({ ...hit, ms: Date.now() - t0, cached: true }));
        const results = [];
        let total = 0;
        for (const p of usable) {
          if (!p.search) continue;
          for (const e of entriesOf(p)) {
            let r;
            try { r = await p.search(e, q); } catch { continue; } // 单个会话读不了不影响整体
            if (!r || !r.total) continue;
            total += r.total;
            results.push({ id: e.id, source: p.id, total: r.total, hits: r.hits });
          }
        }
        results.sort((a, b) => b.total - a.total);
        const payload = { q, total, sessions: results.length, results, ms: Date.now() - t0 };
        searchCache.set(key, payload);
        while (searchCache.size > 40) searchCache.delete(searchCache.keys().next().value);
        return send(res, 200, JSON.stringify(payload));
      }
      if (u.pathname === '/api/session') {
        const hit = findEntry(u.searchParams.get('id'), u.searchParams.get('source'));
        if (!hit) return send(res, 404, JSON.stringify({ error: 'session not found' }));
        return send(res, 200, JSON.stringify(assembleSession(await hit.p.load(hit.e))));
      }
      if (u.pathname === '/api/raw') {
        const toolUseId = u.searchParams.get('toolUseId');
        if (!toolUseId) return send(res, 400, JSON.stringify({ error: 'toolUseId required' }));
        const hit = findEntry(u.searchParams.get('id'), u.searchParams.get('source'));
        if (!hit) return send(res, 404, JSON.stringify({ error: 'session not found' }));
        if (!hit.p.raw) return send(res, 501, JSON.stringify({ error: '该来源不支持按需读取原文' }));
        return send(res, 200, JSON.stringify(await hit.p.raw(hit.e, { toolUseId })));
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
