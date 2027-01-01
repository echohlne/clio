// Claude Code 适配器：发现会话文件、解析、翻译成 core 的归一化 trace。
// core 不认识 JSONL、tool_use、cost-state 这些概念，它们只活在这个目录里。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

const cache = new Map(); // file -> parsed（按大小 + 修改时间判断是否需要重解析）

async function getParsed(file) {
  const st = fs.statSync(file);
  const c = cache.get(file);
  if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) return c;
  const p = await parseFile(file);
  cache.set(file, p);
  return p;
}

function readMeta(jsonlFile) {
  const f = jsonlFile.replace(/\.jsonl$/, '.meta.json');
  try { return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null; } catch { return null; }
}

// <session>/subagents/agent-*.jsonl 以及 <session>/subagents/[workflows/]wf_*/{journal,agent-*}.jsonl
function subFiles(mainFile) {
  const base = path.join(path.dirname(mainFile), path.basename(mainFile, '.jsonl'), 'subagents');
  const subs = [];
  const add = (file, kind, runId) => subs.push({ file, kind, runId, meta: kind === 'journal' ? null : readMeta(file) });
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
