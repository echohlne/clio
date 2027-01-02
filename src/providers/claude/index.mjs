// Claude Code 适配器：发现会话文件、解析、翻译成 core 的归一化 trace。
// core 不认识 JSONL、tool_use、cost-state 这些概念，它们只活在这个目录里。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { num } from '../../core/model.mjs';
import { parseFile } from './parse.mjs';
import { laneSpans } from './spans.mjs';

export const id = 'claude';
export const label = 'Claude Code';
export const implemented = true;

export function root() {
  const cfg = process.env.CLAUDE_CONFIG_DIR;
  return path.join(cfg || path.join(os.homedir(), '.claude'), 'projects');
}

export function available(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

// <projects>/<转义 cwd>/<sessionId>.jsonl
export function list(dir) {
  const out = [];
  let dirs;
  try { dirs = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const sub = path.join(dir, d.name);
    let files;
    try { files = fs.readdirSync(sub, { withFileTypes: true }); } catch { continue; }
    for (const f of files) {
      if (f.isFile() && f.name.endsWith('.jsonl')) out.push({ id: path.basename(f.name, '.jsonl'), file: path.join(sub, f.name), project: d.name });
    }
  }
  return out;
}

// 解析结果缓存：按「大小 + 修改时间」判断是否需要重解析，并限制条数。
// 列表只算摘要、缓存摘要，所以这里不需要（也不应该）把全部会话的原文留在内存里；
// 留最近用过的若干个文件，明细页来回切换就还是热的。
const CACHE_MAX = 24;
const cache = new Map(); // file -> parsed

async function getParsed(file) {
  const st = fs.statSync(file);
  const c = cache.get(file);
  if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) {
    cache.delete(file); cache.set(file, c); // 刷新 LRU 位置
    return c;
  }
  const p = await parseFile(file);
  cache.set(file, p);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return p;
}

function readMeta(jsonlFile) {
  const f = jsonlFile.replace(/\.jsonl$/, '.meta.json');
  try { return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null; } catch { return null; }
}

// <session>/subagents/agent-*.jsonl 以及 <session>/subagents/[workflows/]wf_*/{journal,agent-*}.jsonl
function subPaths(mainFile) {
  const base = path.join(path.dirname(mainFile), path.basename(mainFile, '.jsonl'), 'subagents');
  const subs = [];
  const add = (file, kind, runId) => subs.push({ file, kind, runId });
  const scanRun = (dir, runId) => {
    let inner;
    try { inner = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const w of inner) {
      if (!w.isFile() || !w.name.endsWith('.jsonl')) continue;
      add(path.join(dir, w.name), w.name === 'journal.jsonl' ? 'journal' : 'wf-agent', runId);
    }
  };
  let entries;
  try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { return subs; }
  for (const e of entries) {
    const p = path.join(base, e.name);
    if (e.isFile() && e.name.endsWith('.jsonl')) add(p, 'agent', null);
    else if (e.isDirectory() && e.name.startsWith('wf_')) scanRun(p, e.name);
    else if (e.isDirectory() && e.name === 'workflows') {
      let runs;
      try { runs = fs.readdirSync(p, { withFileTypes: true }); } catch { continue; }
      for (const r of runs) if (r.isDirectory() && r.name.startsWith('wf_')) scanRun(path.join(p, r.name), r.name);
    }
  }
  return subs;
}

function subFiles(mainFile) {
  return subPaths(mainFile).map((s) => ({ ...s, meta: s.kind === 'journal' ? null : readMeta(s.file) }));
}

// 指纹：主文件 + 全部子代理文件的大小与修改时间。列表据此判断摘要能不能复用，
// 不解析内容，所以很便宜；子代理文件单独变化也能发现。
export function fingerprint(entry) {
  const stamp = (f) => { try { const st = fs.statSync(f); return `${st.size}:${st.mtimeMs}`; } catch { return 'x'; } };
  return [stamp(entry.file), ...subPaths(entry.file).map((s) => stamp(s.file))].join('|');
}

export async function load(entry) {
  const mainFile = entry.file;
  const main = await getParsed(mainFile);
  const subs = [];
  for (const s of subFiles(mainFile)) subs.push({ parsed: await getParsed(s.file), kind: s.kind, runId: s.runId, meta: s.meta });

  const journals = new Map();
  for (const s of subs) if (s.kind === 'journal') journals.set(s.runId, s.parsed);

  const mainSpans = [];
  laneSpans(main, 'main', mainSpans);
  const parts = [{
    laneId: 'main', kind: 'main', label: '主线程',
    start: main.start, end: main.end,
    ownToolUseIds: [...main.toolUses.keys()],
    spans: mainSpans, prompts: main.prompts, events: main.events,
  }];

  const workflows = new Map();
  for (const s of subs) {
    if (s.kind === 'journal') continue;
    const p = s.parsed;
    const fallback = path.basename(p.file, '.jsonl');
    const agentId = Object.keys(p.agentIds).sort((a, b) => p.agentIds[b] - p.agentIds[a])[0]
      || fallback.match(/^agent-([A-Za-z0-9]+)/)?.[1] || null;
    const isWf = s.kind === 'wf-agent';
    const laneId = isWf ? `wf:${s.runId}:${agentId ?? fallback}` : `agent:${agentId ?? fallback}`;
    const spans = [];
    laneSpans(p, laneId, spans);
    // 工作流 agent 的名字在 journal 的 started 记录里
    const started = isWf ? journals.get(s.runId)?.journal.find((e) => e.type === 'started' && e.agentId === agentId) : null;
    parts.push({
      laneId, kind: isWf ? 'workflow-agent' : 'subagent',
      label: s.meta?.description || (started ? [started.phase, started.label].filter(Boolean).join(' · ') : null),
      agentId, runId: s.runId ?? null, agentType: s.meta?.agentType ?? null, spawnDepth: s.meta?.spawnDepth ?? null,
      finished: s.meta?.finished ?? null, stoppedByUser: !!s.meta?.stoppedByUser, model: s.meta?.model ?? null,
      parentToolUseId: s.meta?.toolUseId ?? null,
      ownToolUseIds: [...p.toolUses.keys()],
      start: p.start, end: p.end, spans, prompts: p.prompts, events: p.events,
    });
    if (isWf) {
      let w = workflows.get(s.runId);
      if (!w) { w = { id: `wf:${s.runId}`, runId: s.runId, label: null, start: p.start, end: p.end }; workflows.set(s.runId, w); }
      w.start = Math.min(w.start ?? Infinity, p.start ?? Infinity);
      w.end = Math.max(w.end ?? 0, p.end ?? 0);
    }
  }

  const billed = main.cost ? {
    startTime: num(main.cost.startTime),
    totalCostUSD: num(main.cost.totalCostUSD),
    totalAPIDuration: num(main.cost.totalAPIDuration),
    totalToolDuration: num(main.cost.totalToolDuration),
    byModel: Object.fromEntries(Object.entries(main.cost.modelUsage || {}).map(([model, u]) => [model, {
      input: num(u.inputTokens), output: num(u.outputTokens),
      cacheRead: num(u.cacheReadInputTokens), cacheCreate: num(u.cacheCreationInputTokens),
      costUSD: num(u.costUSD),
    }])),
  } : null;

  return {
    id: main.meta.sessionId || path.basename(mainFile, '.jsonl'),
    source: id,
    file: mainFile,
    meta: {
      title: main.meta.title || null, customTitle: main.meta.customTitle || null,
      cwd: main.meta.cwd || null, gitBranch: main.meta.gitBranch || null,
      version: main.meta.version || null, entrypoint: main.meta.entrypoint || null,
      project: entry.project ?? path.basename(path.dirname(mainFile)),
    },
    start: main.start, end: main.end,
    lines: main.lines,
    bytes: main.size + subs.reduce((a, s) => a + s.parsed.size, 0),
    billed,
    parts,
    workflows: [...workflows.values()],
  };
}

// ── 内容搜索 ────────────────────────────────────────────────────────────────
// 逐行扫原文（主文件 + 子代理文件）。整行先做一次便宜的预筛，只解析命中的那几行；
// 片段取自可读文本（提问 / 回答 / 工具入参 / 工具结果），不是原始 JSON 行。
const MAX_HITS = 5;
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tooBig = (line) => line.length > 200000; // 单行超过 200KB 的是记账快照，不是对话内容

// 一行里能当正文读的部分，以及它属于谁
function readable(o) {
  const c = o?.message?.content;
  if (typeof c === 'string') return { role: o.type === 'user' ? '提问' : '内容', text: c };
  if (!Array.isArray(c)) return null;
  const parts = [];
  let role = null;
  for (const b of c) {
    if (!b) continue;
    if (b.type === 'text') { parts.push(String(b.text ?? '')); role = role || (o.type === 'user' ? '提问' : '回答'); }
    else if (b.type === 'thinking') { parts.push(String(b.thinking ?? '')); role = role || '思考'; }
    else if (b.type === 'tool_use') { parts.push(`[${b.name}] ${JSON.stringify(b.input ?? null)}`); role = role || '工具入参'; }
    else if (b.type === 'tool_result') { parts.push(resultText(b.content)); role = role || '工具结果'; }
  }
  return parts.length ? { role, text: parts.join('\n') } : null;
}

export async function search(entry, q) {
  const needle = String(q);
  if (needle.length < 2) return { total: 0, hits: [] };
  const re = new RegExp(reEsc(needle), 'i');
  // 有些行把 < > " 存成了 \u003c 之类的转义，原样搜会漏；多备一个转义写法
  const alt = needle.replace(/[<>"]/g, (c) => (c === '"' ? '\\"' : `\\u00${c.charCodeAt(0).toString(16)}`));
  const reAlt = alt === needle ? null : new RegExp(reEsc(alt), 'i');
  const hits = [];
  let total = 0;
  for (const file of [entry.file, ...subPaths(entry.file).map((s) => s.file)]) {
    let stream;
    try { stream = fs.createReadStream(file, { encoding: 'utf8' }); } catch { continue; }
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        if (!re.test(line) && !(reAlt && reAlt.test(line))) continue;
        if (tooBig(line)) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (o.type !== 'user' && o.type !== 'assistant') continue;
        const r = readable(o);
        if (!r) continue;
        const m = re.exec(r.text);
        if (!m) continue; // 命中的是 JSON 外壳（键名、uuid 之类），不算正文命中
        total++;
        if (hits.length >= MAX_HITS) continue;
        const s = Math.max(0, m.index - 60), e = Math.min(r.text.length, m.index + needle.length + 90);
        hits.push({
          role: r.role,
          ts: o.timestamp ? Date.parse(o.timestamp) || null : null,
          snippet: (s ? '…' : '') + r.text.slice(s, e).replace(/\s+/g, ' ').trim() + (e < r.text.length ? '…' : ''),
        });
      }
    } finally { rl.close(); stream.destroy(); }
  }
  return { total, hits };
}

// ── 按需原文 ────────────────────────────────────────────────────────────────
// 工具的入参与结果体积不可控（几十 KB 到几 MB），不进明细接口；点开时才扫这一个会话的文件。
const RAW_CAP = 200000; // 单块字符上限，超出截断并标明

const clip = (s) => {
  const t = String(s ?? '');
  return t.length > RAW_CAP ? { text: t.slice(0, RAW_CAP), truncated: true, length: t.length } : { text: t, truncated: false, length: t.length };
};

function resultText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((b) => {
      if (typeof b === 'string') return b;
      if (b?.type === 'text') return String(b.text ?? '');
      if (b?.type === 'image') return `[图片 ${b.source?.media_type || ''}${b.source?.data ? ` · 约 ${Math.round(b.source.data.length * 0.75 / 1024)} KB` : ''}]`;
      return `[${b?.type || '未知内容块'}]`;
    }).join('\n');
  }
  return JSON.stringify(content);
}

export async function raw(entry, { toolUseId }) {
  const out = { toolUseId, name: null, input: null, result: null };
  const files = [entry.file, ...subPaths(entry.file).map((s) => s.file)];
  for (const file of files) {
    if (out.input && out.result) break;
    let stream;
    try { stream = fs.createReadStream(file, { encoding: 'utf8' }); } catch { continue; }
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        // 便宜的预筛：toolUseId 是随机串，整行不含它就一定无关，省掉绝大部分 JSON.parse
        if (!line.includes(toolUseId)) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        const blocks = Array.isArray(o.message?.content) ? o.message.content : [];
        if (o.type === 'assistant') {
          for (const b of blocks) {
            if (b?.type !== 'tool_use' || b.id !== toolUseId) continue;
            out.name = b.name ?? out.name;
            out.input = clip(JSON.stringify(b.input ?? null, null, 2));
          }
        } else if (o.type === 'user') {
          for (const b of blocks) {
            if (b?.type !== 'tool_result' || b.tool_use_id !== toolUseId) continue;
            out.result = { ...clip(resultText(b.content)), isError: !!b.is_error };
          }
        } else if (o.type === 'declined-call' && o.call?.id === toolUseId) {
          out.name = o.call.name ?? out.name;
          out.input = clip(JSON.stringify(o.call.input ?? null, null, 2));
        }
        if (out.input && out.result) break;
      }
    } finally { rl.close(); stream.destroy(); }
  }
  return out;
}
