// 会话组装：把 provider 给的归一化 trace 拼成「泳道 + 时间轴」模型，并算出汇总。
// 这里不认识任何具体来源：Claude 也好、Codex 也好，进来都是同一份 trace。
import { num, short, flatPath, USAGE_KEYS } from './model.mjs';
import { costRates, estimateCost } from './cost.mjs';

export function assembleSession(trace) {
  const parts = trace.parts;
  const main = parts.find((p) => p.kind === 'main');
  const spans = parts.flatMap((p) => p.spans);

  const lanes = [{ id: 'main', label: '主线程', kind: 'main', depth: 0, parentToolUseId: null, parentLane: null, start: main.start, end: main.end }];

  // 第一遍：每个 part 先各自成一条泳道，暂不建立父子关系
  const subLanes = [];
  for (const p of parts) {
    if (p.kind === 'main') continue;
    subLanes.push({
      id: p.laneId, kind: p.kind === 'workflow-agent' ? 'workflow-agent' : 'subagent',
      agentId: p.agentId ?? null, runId: p.runId ?? null,
      label: p.label ?? null, agentType: p.agentType ?? null, spawnDepth: p.spawnDepth ?? null,
      finished: p.finished ?? null, stoppedByUser: !!p.stoppedByUser, model: p.model ?? null,
      metaToolUseId: p.parentToolUseId ?? null, ownToolUseIds: new Set(p.ownToolUseIds || []),
      start: p.start, end: p.end, parentToolUseId: null, parentLane: null,
    });
  }

  // 第二遍：建立父子关系。优先级：provider 给的权威 toolUseId > 工具结果里的 agentId > 子 part 回显的委派调用
  const byAgentId = new Map();
  const byToolUseId = new Map();
  for (const s of spans) {
    if (s.kind !== 'tool') continue;
    if (s.spawnedAgentId && !byAgentId.has(s.spawnedAgentId)) byAgentId.set(s.spawnedAgentId, s);
    if (!byToolUseId.has(s.toolUseId)) byToolUseId.set(s.toolUseId, []);
    byToolUseId.get(s.toolUseId).push(s);
  }
  const depthCache = new Map();
  const depthOf = (laneId, guard = 0) => {
    if (laneId === 'main') return 0;
    if (depthCache.has(laneId)) return depthCache.get(laneId);
    const l = subLanes.find((x) => x.id === laneId);
    let d = 1;
    if (l?.parentLane && guard < 8) d = depthOf(l.parentLane, guard + 1) + 1;
    depthCache.set(laneId, d);
    return d;
  };
  let linked = 0;
  for (const l of subLanes) {
    let parent = null;
    if (l.metaToolUseId) parent = (byToolUseId.get(l.metaToolUseId) || []).find((s) => s.lane !== l.id) || null;
    if (!parent && l.agentId) parent = byAgentId.get(l.agentId) || null;
    if (!parent) {
      for (const id of l.ownToolUseIds) {
        const cand = (byToolUseId.get(id) || []).find((s) => s.lane !== l.id && s.delegation);
        if (cand) { parent = cand; break; }
      }
    }
    if (parent && parent.lane !== l.id) {
      linked++;
      l.parentToolUseId = parent.toolUseId;
      l.parentLane = parent.lane;
      parent.childLane = l.id;
      l.label = l.label || parent.summary || null;
      // 子代理文件开头会回显父会话那次委派调用，它不是子代理自己的调用，去掉避免重复计数
      for (let i = spans.length - 1; i >= 0; i--) {
        const s = spans[i];
        if (s.lane === l.id && s.kind === 'tool' && s.toolUseId === parent.toolUseId) spans.splice(i, 1);
      }
    }
    l.label = l.label || `子代理 ${l.agentId ?? ''}`.trim();
  }

  // 工作流：一条 run 泳道 + 其下每个 agent 一条子泳道
  for (const w of trace.workflows || []) {
    const parent = spans.find((s) => s.kind === 'tool' && s.runId === w.runId) || null;
    const runLane = {
      id: w.id, label: `工作流 ${parent?.summary || w.label || w.runId}`, kind: 'workflow',
      depth: parent ? depthOf(parent.lane) + 1 : 1, parentToolUseId: parent?.toolUseId ?? null, parentLane: parent?.lane ?? null,
      start: w.start, end: w.end,
    };
    lanes.push(runLane);
    if (parent) parent.childLane = runLane.id;
    for (const l of subLanes) if (l.runId === w.runId) l.parentLane = runLane.id;
  }
  for (const l of subLanes) {
    lanes.push({
      id: l.id, label: l.label, kind: l.kind, agentId: l.agentId, runId: l.runId, agentType: l.agentType,
      depth: Math.min(depthOf(l.id), 6), parentToolUseId: l.parentToolUseId, parentLane: l.parentLane,
      finished: l.finished, stoppedByUser: l.stoppedByUser, start: l.start, end: l.end,
    });
  }
  lanes.sort((a, b) => a.depth - b.depth || (a.start ?? 0) - (b.start ?? 0));

  // 汇总：token / 成本
  const rates = costRates(trace.billed);
  let t0 = Infinity, t1 = 0;
  const tokensByLane = {};
  const tokensByModel = {};
  const querySources = {};
  // 按「请求实际发生的那天」分桶：跨天续用的会话会在它用过的每一天各留一份，
  // 首页活动图据此画柱，而不是把整段会话的 token 全堆在开始那天。
  const daily = new Map();
  for (const s of spans) {
    if (Number.isFinite(s.start)) t0 = Math.min(t0, s.start);
    if (Number.isFinite(s.end)) t1 = Math.max(t1, s.end);
    if (s.kind !== 'llm') continue;
    const u = s.usage;
    s.contextTokens = num(u.input) + num(u.cacheRead) + num(u.cacheCreate);
    s.totalTokens = s.contextTokens + num(u.output);
    s.costEst = estimateCost(u, s.model, rates);
    if (Number.isFinite(s.start)) {
      const day = new Date(s.start); day.setHours(0, 0, 0, 0);
      const k = day.getTime();
      daily.set(k, (daily.get(k) || 0) + s.totalTokens);
    }
    const acc = (obj, k) => {
      const a = (obj[k] ||= { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, total: 0, cost: 0, requests: 0 });
      for (const key of USAGE_KEYS) a[key] += num(u[key]);
      a.total += s.totalTokens; a.requests += 1;
      if (s.costEst != null) a.cost += s.costEst;
    };
    acc(tokensByLane, s.lane);
    if (s.model) acc(tokensByModel, s.model);
    const qs = s.querySource || '(unknown)';
    querySources[qs] = (querySources[qs] || 0) + 1;
  }
  if (!Number.isFinite(t0)) t0 = main.start ?? 0;
  if (!t1) t1 = main.end ?? t0;

  const toolSpans = spans.filter((s) => s.kind === 'tool');
  const llmSpans = spans.filter((s) => s.kind === 'llm');
  const prompts = parts.flatMap((p) => (p.prompts || []).map((x) => ({ ...x, lane: p.laneId }))).sort((a, b) => a.ts - b.ts);
  const events = parts.flatMap((p) => (p.events || []).map((e) => ({ ...e, lane: p.laneId }))).sort((a, b) => a.ts - b.ts);

  const tokens = Object.values(tokensByModel).reduce((a, m) => ({
    input: a.input + m.input, output: a.output + m.output,
    cacheRead: a.cacheRead + m.cacheRead, cacheCreate: a.cacheCreate + m.cacheCreate, total: a.total + m.total,
  }), { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, total: 0 });

  // 官方计费口径（provider 的 billed）覆盖整个会话生命周期，文件里可能只留了后一段
  const billed = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, total: 0, costUSD: 0, byModel: {} };
  for (const [model, u] of Object.entries(trace.billed?.byModel || {})) {
    const b = { input: num(u.input), output: num(u.output), cacheRead: num(u.cacheRead), cacheCreate: num(u.cacheCreate), costUSD: num(u.costUSD) };
    b.total = b.input + b.output + b.cacheRead + b.cacheCreate;
    billed.byModel[model] = b;
    for (const k of ['input', 'output', 'cacheRead', 'cacheCreate', 'total']) billed[k] += b[k];
    billed.costUSD += b.costUSD;
  }
  const coverage = billed.total > 0 ? tokens.total / billed.total : null;
  const cost = trace.billed
    ? { totalCostUSD: num(trace.billed.totalCostUSD), totalAPIDuration: num(trace.billed.totalAPIDuration), totalToolDuration: num(trace.billed.totalToolDuration) }
    : null;

  spans.sort((a, b) => a.start - b.start);

  // 可疑耗时：起始时刻只有上界（没有权威起始记录）的工具调用，如果窗口内整个会话（含子代理）
  // 没有任何其他活动，且跨度 ≥ 30 分钟，那它更可能是「会话被中断后恢复」而不是真跑了这么久。
  // 记录上两者无法区分，所以只打标记，不改时长，由界面决定怎么展示。
  const acts = [];
  for (const s of spans) { if (Number.isFinite(s.start)) acts.push(s.start); if (Number.isFinite(s.end)) acts.push(s.end); }
  for (const p of prompts) if (Number.isFinite(p.ts)) acts.push(p.ts);
  for (const e of events) if (Number.isFinite(e.ts)) acts.push(e.ts);
  acts.sort((a, b) => a - b);
  const hasActivityInside = (a, b) => {
    let lo = 0, hi = acts.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (acts[mid] <= a) lo = mid + 1; else hi = mid; }
    return lo < acts.length && acts[lo] < b;
  };
  for (const s of spans) {
    if (s.kind !== 'tool' || s.startQuality !== 'bound' || s.dur == null || s.dur < 1800000) continue;
    if (!hasActivityInside(s.start + 1, s.end - 1)) s.suspect = true;
  }

  // 编辑过的文件：按归一化路径聚合；只统计 provider 标记为 edit 的调用
  const cwdFlat = trace.meta.cwd ? flatPath(trace.meta.cwd).replace(/\/+$/, '') : null;
  const cwdKey = cwdFlat ? cwdFlat.toLowerCase() : null;
  const filesMap = new Map();
  for (const s of spans) {
    if (s.kind !== 'tool' || !s.edit || !s.file) continue;
    const flat = flatPath(s.file);
    const key = flat.toLowerCase();
    let f = filesMap.get(key);
    if (!f) {
      f = {
        path: flat, rel: cwdKey && key.startsWith(cwdKey + '/') ? flat.slice(cwdFlat.length + 1) : flat,
        calls: 0, writes: 0, errors: 0, denied: 0, pending: 0, added: 0, removed: 0,
        first: s.start, last: s.end ?? s.start, durMs: 0, lanes: [], firstSpanId: s.id, spanIds: [],
      };
      filesMap.set(key, f);
    }
    const ok = !s.isError && !s.denied;
    f.calls++;
    if (s.editKind === 'write') f.writes++;
    if (s.isError) f.errors++;
    if (s.denied) f.denied++;
    if (s.pending) f.pending++;
    if (ok) { f.added += num(s.added); f.removed += num(s.removed); }
    f.first = Math.min(f.first, s.start);
    f.last = Math.max(f.last, s.end ?? s.start);
    f.durMs += num(s.dur);
    if (!f.lanes.includes(s.lane)) f.lanes.push(s.lane);
    f.spanIds.push(s.id);
  }
  const files = [...filesMap.values()].sort((a, b) => b.calls - a.calls || (b.added + b.removed) - (a.added + a.removed));

  // 标题：优先用会话自带的标题；没有就拿第一条像样的提问。
  // 有些会话的第一条「提问」只是个占位标签（例如探测模型身份用的 <identity>），拿它当标题等于没标题，
  // 这时退到第一条助手文本——它至少说了这个会话在干什么。
  const TAG_ONLY = /^\s*<[A-Za-z][\w:-]*>\s*$/;
  const titlePrompt = prompts.find((x) => x.human && !TAG_ONLY.test(x.text)) || prompts.find((x) => !TAG_ONLY.test(x.text));
  const titleAnswer = llmSpans.flatMap((s) => s.blocks || []).find((b) => b.type === 'text' && b.text && !TAG_ONLY.test(b.text));

  return {
    id: trace.id,
    source: trace.source,
    file: trace.file,
    meta: trace.meta,
    t0, t1,
    lanes,
    spans,
    files,
    prompts, events,
    summary: {
      id: trace.id,
      source: trace.source,
      title: trace.meta.customTitle || trace.meta.title || short(titlePrompt?.text || titleAnswer?.text || '(无标题)', 80),
      cwd: trace.meta.cwd || null, gitBranch: trace.meta.gitBranch || null, version: trace.meta.version || null,
      entrypoint: trace.meta.entrypoint || null, project: trace.meta.project || null,
      start: main.start, end: main.end, wallMs: main.end != null && main.start != null ? main.end - main.start : null,
      costStateStart: trace.billed?.startTime ?? null,
      lines: trace.lines, bytes: trace.bytes,
      llmRequests: llmSpans.length,
      llmNoResponse: llmSpans.filter((s) => s.noResponse).length,
      llmNoStart: llmSpans.filter((s) => !s.startExact).length,
      toolCalls: toolSpans.length,
      toolErrors: toolSpans.filter((s) => s.isError).length,
      toolDenied: toolSpans.filter((s) => s.denied).length,
      toolPending: toolSpans.filter((s) => s.pending).length,
      toolSuspect: toolSpans.filter((s) => s.suspect).length,
      filesEdited: files.length,
      editCalls: files.reduce((a, f) => a + f.calls, 0),
      linesAdded: files.reduce((a, f) => a + f.added, 0),
      linesRemoved: files.reduce((a, f) => a + f.removed, 0),
      toolSlowestMs: toolSpans.reduce((a, s) => Math.max(a, s.dur ?? 0), 0),
      humanPrompts: prompts.filter((x) => x.human).length,
      subagents: lanes.filter((l) => l.kind === 'subagent').length,
      subagentsLinked: linked,
      workflowAgents: lanes.filter((l) => l.kind === 'workflow-agent').length,
      workflows: lanes.filter((l) => l.kind === 'workflow').length,
      compactions: events.filter((e) => e.subtype === 'compact_boundary').length,
      modelFallbacks: events.filter((e) => e.subtype === 'model_fallback').length,
      models: Object.keys(tokensByModel),
      querySources,
      cost, billed, coverage,
      tokensByLane, tokensByModel, tokens,
      // [本地日零点 ms, 当天 token 合计]，按时间升序；首页活动图用它按天归账
      daily: [...daily.entries()].sort((a, b) => a[0] - b[0]),
      costEstTotal: Object.values(tokensByModel).reduce((a, m) => a + m.cost, 0),
    },
  };
}
