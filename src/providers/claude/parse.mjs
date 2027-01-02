// Claude Code 会话记录解析：把 ~/.claude/projects 下的 JSONL 还原成「请求 / 工具 / 子代理」中间结构。
// 只读，不改写任何会话文件。产物是 Claude 专用的中间结构，由 spans.mjs 翻译成 core 的归一化 span。
import fs from 'node:fs';
import readline from 'node:readline';
import { num, short } from '../../core/model.mjs';

const ms = (s) => (s ? Date.parse(s) : NaN);

const USAGE_FIELDS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];

// 记账行：与调用树无关，跳过（其中 blob/shape 单行可达几十 KB）
const SKIP = new Set([
  'api-request-blob', 'api-request-shape', 'api-request-route', 'atis-latch', 'mode', 'permission-mode',
  'last-prompt', 'file-history-snapshot', 'file-history-delta', 'queue-operation', 'attachment', 'progress', 'tag',
]);

export function summarizeInput(name, input) {
  if (!input || typeof input !== 'object') return '';
  switch (name) {
    case 'Bash': return short(input.description ? `${input.description} — ${input.command}` : input.command, 140);
    case 'Read': case 'Write': case 'Edit': case 'NotebookEdit': return short(input.file_path || input.notebook_path, 140);
    case 'Glob': case 'Grep': return short([input.pattern, input.path].filter(Boolean).join('  in  '), 140);
    case 'WebFetch': return short(input.url, 140);
    case 'WebSearch': return short(input.query, 140);
    case 'Agent': return short([input.subagent_type, input.description].filter(Boolean).join(' · '), 140);
    case 'Workflow': return short(input.name || input.meta?.name || input.script, 100);
    case 'Skill': return short(input.skill || input.name, 100);
    case 'TaskCreate': case 'TaskUpdate': return short(input.subject || input.taskId, 120);
    default: {
      const parts = [];
      for (const [k, v] of Object.entries(input)) {
        if (parts.length >= 3) break;
        if (v == null || typeof v === 'object') continue;
        parts.push(`${k}=${short(v, 60)}`);
      }
      return parts.join('  ');
    }
  }
}

export async function parseFile(file) {
  const st = fs.statSync(file);
  const p = {
    file, size: st.size, mtimeMs: st.mtimeMs,
    meta: {}, start: null, end: null,
    api: new Map(), messages: new Map(), msgOrder: [],
    toolUses: new Map(), toolResults: new Map(), callStarted: new Map(),
    declined: [], prompts: [], events: [], journal: [], cost: null, costCount: 0,
    querySources: {}, rowTypes: {}, agentIds: {}, toolsUsed: new Set(), forkRefs: [],
    lines: 0, badLines: 0,
  };

  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    p.lines++;
    let o;
    try { o = JSON.parse(line); } catch { p.badLines++; continue; }
    const t = o.type || '(none)';
    p.rowTypes[t] = (p.rowTypes[t] || 0) + 1;
    const ts = ms(o.timestamp);
    if (Number.isFinite(ts)) {
      if (p.start == null || ts < p.start) p.start = ts;
      if (p.end == null || ts > p.end) p.end = ts;
    }
    if (o.sessionId && !p.meta.sessionId) p.meta.sessionId = o.sessionId;
    if (o.cwd && !p.meta.cwd) p.meta.cwd = o.cwd;
    if (o.version && !p.meta.version) p.meta.version = o.version;
    if (o.gitBranch && !p.meta.gitBranch) p.meta.gitBranch = o.gitBranch;
    if (o.entrypoint && !p.meta.entrypoint) p.meta.entrypoint = o.entrypoint;
    if (o.agentId) p.agentIds[o.agentId] = (p.agentIds[o.agentId] || 0) + 1;
    if (SKIP.has(t)) continue;

    switch (t) {
      case 'api-request': {
        p.api.set(o.id, {
          id: o.id, ts, model: o.params?.model, querySource: o.querySource || null,
          maxTokens: o.params?.max_tokens, effort: o.params?.output_config?.effort ?? null,
        });
        if (o.querySource) p.querySources[o.querySource] = (p.querySources[o.querySource] || 0) + 1;
        break;
      }
      case 'assistant': {
        const m = o.message || {};
        const key = m.id || o.requestRef || o.uuid;
        let g = p.messages.get(key);
        if (!g) {
          g = {
            key, requestRef: o.requestRef || null, model: m.model || null, tsFirst: ts, tsLast: ts,
            usage: {}, usageKeys: new Set(), blocks: [], blockKeys: new Set(), toolUseIds: [],
            stopReason: null, effort: o.effort ?? null, attributionSkill: o.attributionSkill ?? null,
            attributionAgent: o.attributionAgent ?? null, isApiError: !!o.isApiErrorMessage, agentId: o.agentId ?? null,
            thinkingMs: 0,
          };
          p.messages.set(key, g);
          p.msgOrder.push(g);
        }
        if (Number.isFinite(ts)) {
          if (!(g.tsFirst <= ts)) g.tsFirst = ts;
          if (!(g.tsLast >= ts)) g.tsLast = ts;
        }
        if (o.requestRef && !g.requestRef) g.requestRef = o.requestRef;
        if (m.model) g.model = m.model;
        if (m.stop_reason) g.stopReason = m.stop_reason;
        if (o.effort != null) g.effort = o.effort;
        if (o.attributionSkill) g.attributionSkill = o.attributionSkill;
        if (o.attributionAgent) g.attributionAgent = o.attributionAgent;
        g.thinkingMs = Math.max(g.thinkingMs, num(o.thinkingDurationMs));
        if (m.usage) {
          for (const f of USAGE_FIELDS) g.usage[f] = Math.max(num(g.usage[f]), num(m.usage[f]));
          for (const k of Object.keys(m.usage)) g.usageKeys.add(k);
        }
        const content = m.content;
        const blocks = Array.isArray(content) ? content : typeof content === 'string' ? [{ type: 'text', text: content }] : [];
        for (const b of blocks) {
          if (!b || typeof b !== 'object') continue;
          // 原文整段保留（明细页按需解析，只影响被点开的那一个会话）；去重键仍用压掉空白的短版本
          const text = b.type === 'text' ? String(b.text ?? '') : b.type === 'thinking' ? String(b.thinking ?? '') : '';
          const bk = o.apiBlockIndex != null ? `i${o.apiBlockIndex}` : `${b.type}:${short(text, 80)}:${b.id || ''}`;
          if (g.blockKeys.has(bk)) continue;
          g.blockKeys.add(bk);
          g.blocks.push({ type: b.type, text, len: text.length });
          if (b.type === 'tool_use') {
            g.toolUseIds.push(b.id);
            p.toolUses.set(b.id, {
              id: b.id, name: b.name, input: b.input, summary: summarizeInput(b.name, b.input),
              ts, requestRef: o.requestRef || null, msgKey: key, agentId: o.agentId ?? null,
              streamMs: num(o.toolInputStreamMs),
            });
          }
        }
        break;
      }
      case 'user': {
        const c = o.message?.content;
        const human = o.origin?.kind === 'human' || ['typed', 'sdk', 'queued', 'suggestion_accepted'].includes(o.promptSource);
        const pushPrompt = (text) => {
          if (o.isMeta || o.isCompactSummary) return;
          p.prompts.push({
            // text 是完整原文；preview 供列表行标签用（原文可能几十 KB，不能塞进 title 属性）
            ts, text, preview: short(text, 200), len: text.length, human,
            promptSource: o.promptSource ?? null, origin: o.origin?.kind ?? null, turnOrigin: o.turnOrigin ?? null,
            turnIndex: o.turnPosition?.turnIndex ?? null, promptId: o.promptId ?? null, agentId: o.agentId ?? null,
          });
        };
        if (Array.isArray(c)) {
          let hasResult = false;
          for (const b of c) {
            if (b?.type !== 'tool_result') continue;
            hasResult = true;
            p.toolResults.set(b.tool_use_id, {
              id: b.tool_use_id, ts, isError: !!b.is_error,
              bytes: JSON.stringify(b.content ?? '').length,
              permission: o.permissionDecision ?? null,
              toolUseResult: o.toolUseResult ?? null,
              sourceAssistantUuid: o.sourceToolAssistantUUID ?? null,
              denial: o.toolDenialKind ? { kind: o.toolDenialKind, byPerson: !!o.toolDenialByPerson, beforeRun: !!o.toolDenialBeforeRun } : null,
            });
          }
          // SDK / 非交互会话把提问放在数组的 text 块里，字符串分支接不到。
          // 只认真人或 SDK 发起的行：「[Request interrupted by user…]」这类中断标记没有 promptSource，
          // 不会被算成提问；带 tool_result 的行是工具回传，也不是提问。
          if (human && !hasResult) {
            const text = c.filter((b) => b?.type === 'text').map((b) => String(b.text ?? '')).join('\n').trim();
            if (text) pushPrompt(text);
          }
        } else if (typeof c === 'string') {
          pushPrompt(c);
        }
        break;
      }
      case 'call-started':
        p.callStarted.set(o.toolUseId, { ts, name: o.name, input: o.input });
        break;
      case 'declined-call':
        p.declined.push({ id: o.call?.id, name: o.call?.name, ts: ms(o.call?.at) || ts, summary: summarizeInput(o.call?.name, o.call?.input), fromHost: !!o.call?.fromHost });
        break;
      case 'cost-state':
        p.costCount++;
        p.cost = {
          totalCostUSD: num(o.totalCostUSD), totalAPIDuration: num(o.totalAPIDuration),
          totalAPIDurationWithoutRetries: num(o.totalAPIDurationWithoutRetries),
          totalToolDuration: num(o.totalToolDuration), totalDuration: num(o.totalDuration),
          linesAdded: num(o.totalLinesAdded), linesRemoved: num(o.totalLinesRemoved),
          startTime: num(o.startTime), hasUnknownModelCost: !!o.hasUnknownModelCost,
          modelUsage: o.modelUsage && typeof o.modelUsage === 'object' ? o.modelUsage : {},
        };
        break;
      case 'ai-title':
        p.meta.title = o.aiTitle || p.meta.title;
        break;
      case 'custom-title':
        p.meta.customTitle = o.customTitle || p.meta.customTitle;
        break;
      case 'tools-used':
        for (const n of o.tools || []) p.toolsUsed.add(n);
        break;
      case 'fork-context-ref':
        p.forkRefs.push({ agentId: o.agentId, parentSessionId: o.parentSessionId, parentLastUuid: o.parentLastUuid, contextLength: o.contextLength });
        break;
      case 'started': case 'result': case 'launched':
        p.journal.push({ type: t, key: o.key ?? null, agentId: o.agentId ?? null, label: o.label ?? null, phase: o.phase ?? null, toolsUsed: o.toolsUsed ?? null });
        break;
      case 'system': {
        const ev = { ts, subtype: o.subtype || 'unknown', level: o.level ?? null, content: o.content ? short(o.content, 300) : null, agentId: o.agentId ?? null };
        if (o.subtype === 'turn_duration') { ev.dur = num(o.durationMs); ev.messageCount = num(o.messageCount); }
        if (o.subtype === 'compact_boundary') {
          const cm = o.compactMetadata || {};
          ev.compact = { trigger: cm.trigger, preTokens: num(cm.preTokens), postTokens: num(cm.postTokens), dur: num(cm.durationMs), dropped: num(cm.cumulativeDroppedTokens) };
        }
        if (o.subtype === 'model_fallback') { ev.originalModel = o.originalModel; ev.fallbackModel = o.fallbackModel; ev.trigger = o.trigger; }
        p.events.push(ev);
        break;
      }
      default:
        break;
    }
  }
  return p;
}
