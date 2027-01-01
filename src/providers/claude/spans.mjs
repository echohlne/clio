// Claude 中间结构 → core 的归一化 span。工具名语义（只读 / 编辑 / 委派）只在这里判定。
import { num } from '../../core/model.mjs';
import { summarizeInput } from './parse.mjs';

const USAGE_FIELDS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];

const READONLY = new Set(['Read', 'Glob', 'Grep']);
const EDIT = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const DELEGATION = /^(Agent|Task|Workflow)$/;

const normUsage = (u) => ({
  input: num(u.input_tokens), output: num(u.output_tokens),
  cacheRead: num(u.cache_read_input_tokens), cacheCreate: num(u.cache_creation_input_tokens),
});

export function laneSpans(parsed, laneId, out) {
  // 模型请求：按 requestRef 聚合（一次请求的多个流式块合并）
  const groups = new Map();
  for (const g of parsed.msgOrder) {
    const k = g.requestRef || `msg:${g.key}`;
    let r = groups.get(k);
    if (!r) {
      r = { key: k, requestRef: g.requestRef, msgs: [], tsFirst: g.tsFirst, tsLast: g.tsLast, model: null, usage: {}, blocks: [], toolUseIds: [], stopReason: null, effort: null, attributionSkill: null, attributionAgent: null, isApiError: false, thinkingMs: 0 };
      groups.set(k, r);
    }
    r.msgs.push(g);
    r.tsFirst = Math.min(r.tsFirst, g.tsFirst);
    r.tsLast = Math.max(r.tsLast, g.tsLast);
    if (g.model) r.model = g.model;
    for (const f of USAGE_FIELDS) r.usage[f] = num(r.usage[f]) + num(g.usage[f]);
    r.blocks.push(...g.blocks);
    r.toolUseIds.push(...g.toolUseIds);
    if (g.stopReason) r.stopReason = g.stopReason;
    if (g.effort != null) r.effort = g.effort;
    if (g.attributionSkill) r.attributionSkill = g.attributionSkill;
    if (g.attributionAgent) r.attributionAgent = g.attributionAgent;
    if (g.isApiError) r.isApiError = true;
    r.thinkingMs = Math.max(r.thinkingMs, g.thinkingMs);
  }
  for (const r of groups.values()) {
    const api = r.requestRef ? parsed.api.get(r.requestRef) : null;
    const start = api && Number.isFinite(api.ts) ? api.ts : null;
    out.push({
      kind: 'llm', lane: laneId, id: `llm:${laneId}:${r.key}`,
      start: start ?? r.tsFirst, end: r.tsLast, dur: start != null ? r.tsLast - start : null,
      startExact: start != null, startQuality: start != null ? 'exact' : 'bound',
      model: r.model || api?.model || null, requestedModel: api?.model || null, querySource: api?.querySource || null,
      usage: normUsage(r.usage), blocks: r.blocks, toolUseIds: r.toolUseIds, stopReason: r.stopReason, effort: r.effort ?? api?.effort ?? null,
      attributionSkill: r.attributionSkill, attributionAgent: r.attributionAgent, isApiError: r.isApiError, thinkingMs: r.thinkingMs,
      requestRef: r.requestRef,
    });
  }
  // 只有请求、没有响应行的（失败/中断）
  const groupKeys = new Set(groups.keys());
  for (const a of parsed.api.values()) {
    if (!groupKeys.has(a.id)) {
      out.push({
        kind: 'llm', lane: laneId, id: `llm:${laneId}:${a.id}:noresp`, start: a.ts, end: a.ts, dur: null, startExact: true, startQuality: 'exact',
        model: a.model, requestedModel: a.model, querySource: a.querySource, usage: normUsage({}), blocks: [], toolUseIds: [],
        stopReason: null, effort: a.effort, attributionSkill: null, attributionAgent: null, isApiError: true, thinkingMs: 0,
        requestRef: a.id, noResponse: true,
      });
    }
  }

  // 工具调用
  const declinedIds = new Set(parsed.declined.map((d) => d.id));
  for (const tu of parsed.toolUses.values()) {
    const cs = parsed.callStarted.get(tu.id);
    const res = parsed.toolResults.get(tu.id);
    const end = res && Number.isFinite(res.ts) ? res.ts : null;
    // 起始时刻：优先 call-started。缺失时不能直接用 assistant 行的时间戳——会话可能被中断，
    // 这批调用要等恢复后才真正执行，等待时间会被算进耗时。若同一条 assistant 消息里的兄弟调用
    // 有 call-started，且比发出时刻晚、又不晚于本调用的结果时刻，说明这批是那时才开始跑的，用它当起始；
    // 兄弟晚于本调用结果才开始的（顺序执行），不能借用，否则会算出负耗时。
    let start = cs && Number.isFinite(cs.ts) ? cs.ts : tu.ts;
    let startFrom = cs && Number.isFinite(cs.ts) ? 'call-started' : 'assistant';
    let startQuality = cs && Number.isFinite(cs.ts) ? 'exact' : 'bound';
    if (startFrom === 'assistant') {
      const sibs = (tu.msgKey && parsed.messages.get(tu.msgKey)?.toolUseIds) || [];
      let minSib = Infinity;
      for (const id of sibs) {
        if (id === tu.id) continue;
        const c = parsed.callStarted.get(id);
        if (c && Number.isFinite(c.ts)) minSib = Math.min(minSib, c.ts);
      }
      if (minSib !== Infinity && minSib > tu.ts && (end == null || minSib <= end)) { start = minSib; startFrom = 'sibling'; startQuality = 'inferred'; }
    }
    const tur = res?.toolUseResult && typeof res.toolUseResult === 'object' ? res.toolUseResult : null;
    // 编辑类工具：记下目标文件与增删行数（structuredPatch 里的 +/- 行），供「编辑过的文件」汇总
    const file = tu.input?.file_path ?? tu.input?.notebook_path ?? tur?.filePath ?? null;
    let added = 0, removed = 0;
    if (Array.isArray(tur?.structuredPatch)) {
      for (const h of tur.structuredPatch) for (const ln of h?.lines || []) { if (ln[0] === '+') added++; else if (ln[0] === '-') removed++; }
    }
    const isEdit = EDIT.has(tu.name);
    out.push({
      kind: 'tool', lane: laneId, id: `tool:${laneId}:${tu.id}`, toolUseId: tu.id, name: tu.name, summary: tu.summary,
      readonly: READONLY.has(tu.name), edit: isEdit, editKind: isEdit ? (tu.name === 'Write' ? 'write' : 'patch') : null,
      delegation: DELEGATION.test(tu.name),
      file, added, removed,
      start, end, dur: end != null ? end - start : null, startExact: !!cs, startFrom, startQuality,
      isError: !!res?.isError, denied: declinedIds.has(tu.id) || !!res?.denial, denial: res?.denial ?? null,
      permission: res?.permission ?? null, resultBytes: res?.bytes ?? null, streamMs: tu.streamMs || 0,
      requestRef: tu.requestRef, spawnedAgentId: tur?.agentId ?? null, runId: tur?.runId ?? null,
      async: !!(tur?.isAsync || tur?.status === 'async_launched'), status: tur?.status ?? null,
      resolvedModel: tur?.resolvedModel ?? null, pending: !res,
    });
  }
  for (const d of parsed.declined) {
    if (parsed.toolUses.has(d.id)) continue;
    out.push({
      kind: 'tool', lane: laneId, id: `tool:${laneId}:${d.id}:declined`, toolUseId: d.id, name: d.name, summary: d.summary,
      readonly: READONLY.has(d.name), edit: EDIT.has(d.name), editKind: null, delegation: DELEGATION.test(d.name),
      file: null, added: 0, removed: 0,
      start: d.ts, end: d.ts, dur: 0, startExact: true, startFrom: 'declined', startQuality: 'exact',
      isError: false, denied: true, denial: { kind: 'declined-call' }, permission: null, resultBytes: null, streamMs: 0,
      requestRef: null, spawnedAgentId: null, runId: null, async: false, status: 'declined', resolvedModel: null, pending: false,
    });
  }
}

export { summarizeInput };
