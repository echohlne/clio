// process/model.ts — 过程视图数据模型（纯函数，无 DOM / i18n 依赖）
//
// 从整段会话消息构建「轮次 → 事件」结构，供调用树/过程视图渲染。
// 刻意不 import i18n / DOM：label 只保留数据性内容（工具名），
// 展示文案由渲染层按 node.kind 套 i18n，因此本模块可在 node 测试环境直接单测。

import { classifyMessage, parseContentParts } from '../pure.ts'
import type { ViewMessage } from '../session-view.ts'

// ── 类型 ──────────────────────────────────────────────────────────────────────

export type NodeKind = 'assistant' | 'tool' | 'subagent' | 'sys'

export interface TreeNode {
  kind: NodeKind
  /** 点击跳转的目标消息 uuid */
  uuid: string
  ts: number
  /** 自身耗时（工具 = 调用→结果；助手 = 距上一事件）；0 表示未知 */
  durMs: number
  /** 数据性标签：工具名（其他 kind 为空，渲染层按 kind 套文案） */
  label: string
  /** 正文（可展开） */
  text: string
  /** 工具结果摘要（单行） */
  resultText: string
  toolName: string
  isError: boolean
  /** 工具调用尚未返回结果 */
  pending: boolean
  tokens: { in: number; out: number } | null
  children: TreeNode[]
  /** 参与关键词搜索的文本 */
  searchText: string
  /** 过滤后是否自身命中 */
  matchSelf: boolean
  /** 过滤后是否需要渲染（自身命中或后代命中） */
  visible: boolean
}

export interface Turn {
  index: number
  userUuid: string | null
  prompt: string
  startTs: number
  endTs: number
  roots: TreeNode[]
  toolCount: number
  errCount: number
  durMs: number
  inTok: number
  outTok: number
  nodeCount: number
  visible: boolean
}

export interface ToolStat {
  name: string
  count: number
  totalMs: number
  errCount: number
}

export interface Model {
  turns: Turn[]
  sysMsgs: ViewMessage[]
  toolStats: ToolStat[]
  msgCount: number
  totalTools: number
  totalErrors: number
  totalDurMs: number
  maxToolDurMs: number
  nodeTotal: number
  truncated: boolean
}

export interface Filter {
  query: string
  errOnly: boolean
  tool: string
}

// ── 时间戳与耗时 ──────────────────────────────────────────────────────────────

/**
 * 时间戳可信区间：2001-09-09 ~ 2096-10-02（毫秒）。
 * JSONL 里有些条目没有 timestamp（Rust 侧解析成 0），也有秒级时间戳的来源；
 * 这两类都不参与耗时计算，否则会算出「现在 − 1970」这种天文数字。
 */
export function isPlausibleTs(ms: number): boolean {
  return ms > 1_000_000_000_000 && ms < 4_100_000_000_000
}

/** 工具耗时：调用与结果两端都要有可信时间戳，否则记为未知（0） */
export function toolDuration(callTs: number, resultTs: number): number {
  if (!isPlausibleTs(callTs) || !isPlausibleTs(resultTs) || resultTs <= callTs) return 0
  return resultTs - callTs
}

// ── 文本工具 ─────────────────────────────────────────────────────────────────

export function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

/** 去掉 content 里的工具块标记，只留正文。
 * 复用 pure.ts 的 parseContentParts（配对闭合标记解析），
 * 不再维护一份与渲染层平行的正则。 */
export function stripTools(s: string): string {
  const parts = parseContentParts(s)
  return oneLine(parts
    .filter((p) => p.kind === 'text')
    .map((p) => p.text)
    .join(' '))
}

export function tokenOf(m: ViewMessage): { in: number; out: number } | null {
  const extra = (m as unknown as Record<string, unknown>)['extra'] as Record<string, unknown> | undefined
  const u = extra?.['tokenUsage'] as { inputTokens?: number; outputTokens?: number } | undefined
  if (!u) return null
  const i = u.inputTokens ?? 0
  const o = u.outputTokens ?? 0
  return i + o > 0 ? { in: i, out: o } : null
}

// ── 模型构建 ──────────────────────────────────────────────────────────────────

export function buildModel(msgs: ViewMessage[], truncated: boolean): Model {
  // 工具结果索引（按 toolUseId）
  const resultByToolId = new Map<string, { isError: boolean; summary: string; ts: number; uuid: string }>()
  for (const m of msgs) {
    if (m.toolResults) {
      for (const r of m.toolResults) {
        resultByToolId.set(r.toolUseId, { isError: r.isError, summary: r.summary, ts: m.timestamp, uuid: m.uuid })
      }
    }
  }

  // 子代理（sidechain）消息按发起它的工具调用归组
  const sidechainByParent = new Map<string, ViewMessage[]>()
  for (const m of msgs) {
    if (m.sidechain !== true) continue
    const key = m.parentToolUseId ?? m.parentUuid ?? ''
    const list = sidechainByParent.get(key)
    if (list) list.push(m)
    else sidechainByParent.set(key, [m])
  }

  const isSys = (m: ViewMessage): boolean => classifyMessage(m).kind === 'SysInjected'
  // 工具结果消息：适配器把 tool_result 块也编码成 ⟪tool:…⟫，classifyMessage 判不出 ToolResult，
  // 因此以「带 toolResults 且去掉工具块后没有正文」为准；它们不参与轮次切分。
  const isResult = (m: ViewMessage): boolean =>
    classifyMessage(m).kind === 'ToolResult'
    || ((m.toolResults?.length ?? 0) > 0 && stripTools(m.content) === '')

  const mainMsgs = msgs.filter((m) => m.sidechain !== true && !isSys(m) && !isResult(m))
  const sysMsgs = msgs.filter((m) => m.sidechain !== true && isSys(m))

  const toolStatsMap = new Map<string, ToolStat>()
  const turns: Turn[] = []
  let maxToolDurMs = 0
  let nodeTotal = 0

  const newTurn = (m: ViewMessage | null): Turn => {
    const turn: Turn = {
      index: turns.length + 1,
      userUuid: m?.uuid ?? null,
      prompt: m ? stripTools(m.content) : '',
      startTs: m?.timestamp ?? 0,
      endTs: m?.timestamp ?? 0,
      roots: [],
      toolCount: 0,
      errCount: 0,
      durMs: 0,
      inTok: 0,
      outTok: 0,
      nodeCount: 0,
      visible: true,
    }
    turns.push(turn)
    return turn
  }

  const countNode = (turn: Turn, node: TreeNode): void => {
    turn.nodeCount++
    nodeTotal++
    if (isPlausibleTs(node.ts) && node.ts > turn.endTs) turn.endTs = node.ts
    for (const c of node.children) countNode(turn, c)
  }

  let cur: Turn | null = null
  let prevTs = 0

  for (const m of mainMsgs) {
    if (m.type === 'user') {
      cur = newTurn(m)
      prevTs = m.timestamp
      continue
    }
    if (m.type !== 'assistant') continue
    if (cur === null) cur = newTurn(null)

    const text = stripTools(m.content)
    const tokens = tokenOf(m)
    const node: TreeNode = {
      kind: 'assistant',
      uuid: m.uuid,
      ts: m.timestamp,
      durMs: isPlausibleTs(prevTs) && isPlausibleTs(m.timestamp) && m.timestamp > prevTs ? m.timestamp - prevTs : 0,
      label: '',
      text,
      resultText: '',
      toolName: '',
      isError: false,
      pending: false,
      tokens,
      children: [],
      searchText: `${text} ${(m.toolCalls ?? []).map((c) => c.name).join(' ')}`.toLowerCase(),
      matchSelf: false,
      visible: true,
    }
    if (tokens) {
      cur.inTok += tokens.in
      cur.outTok += tokens.out
    }
    if (isPlausibleTs(m.timestamp) && m.timestamp > cur.endTs) cur.endTs = m.timestamp
    prevTs = m.timestamp

    for (const call of m.toolCalls ?? []) {
      const res = resultByToolId.get(call.id)
      const durMs = res ? toolDuration(m.timestamp, res.ts) : 0
      if (durMs > maxToolDurMs) maxToolDurMs = durMs
      const inputSummary = oneLine(call.summary.replace(call.name, ''))
      const resultText = res ? oneLine(res.summary) : ''
      const toolNode: TreeNode = {
        kind: 'tool',
        uuid: m.uuid,
        ts: m.timestamp,
        durMs,
        label: call.name,
        text: inputSummary,
        resultText,
        toolName: call.name,
        isError: res?.isError ?? false,
        pending: res === undefined,
        tokens: null,
        children: [],
        searchText: `${call.name} ${inputSummary} ${resultText}`.toLowerCase(),
        matchSelf: false,
        visible: true,
      }
      if (res && isPlausibleTs(res.ts) && res.ts > cur.endTs) cur.endTs = res.ts

      for (const sm of sidechainByParent.get(call.id) ?? []) {
        const stext = stripTools(sm.content)
        toolNode.children.push({
          kind: 'subagent',
          uuid: sm.uuid,
          ts: sm.timestamp,
          durMs: 0,
          label: '',
          text: stext,
          resultText: '',
          toolName: '',
          isError: false,
          pending: false,
          tokens: null,
          children: [],
          searchText: stext.toLowerCase(),
          matchSelf: false,
          visible: true,
        })
      }

      node.children.push(toolNode)
      cur.toolCount++
      if (toolNode.isError) cur.errCount++

      const stat = toolStatsMap.get(call.name)
      if (stat) {
        stat.count++
        stat.totalMs += durMs
        if (toolNode.isError) stat.errCount++
      } else {
        toolStatsMap.set(call.name, {
          name: call.name, count: 1, totalMs: durMs, errCount: toolNode.isError ? 1 : 0,
        })
      }
    }

    cur.roots.push(node)
    countNode(cur, node)
  }

  // 轮次耗时 + 空轮次（只有用户提问、尚无回复）也要显示
  for (const turn of turns) {
    turn.durMs = isPlausibleTs(turn.startTs) && isPlausibleTs(turn.endTs) && turn.endTs > turn.startTs
      ? turn.endTs - turn.startTs
      : 0
    if (turn.roots.length === 0 && turn.prompt === '') turn.visible = false
  }

  const toolStats = Array.from(toolStatsMap.values()).sort((a, b) => b.count - a.count || b.totalMs - a.totalMs)
  const totalTools = toolStats.reduce((s, x) => s + x.count, 0)
  const totalErrors = toolStats.reduce((s, x) => s + x.errCount, 0)

  const firstTs = mainMsgs.find((m) => isPlausibleTs(m.timestamp))?.timestamp ?? 0
  let lastTs = 0
  for (const m of mainMsgs) if (isPlausibleTs(m.timestamp) && m.timestamp > lastTs) lastTs = m.timestamp

  return {
    turns,
    sysMsgs,
    toolStats,
    msgCount: msgs.length,
    totalTools,
    totalErrors,
    totalDurMs: firstTs > 0 && lastTs > firstTs ? lastTs - firstTs : 0,
    maxToolDurMs,
    nodeTotal,
    truncated,
  }
}

// ── 过滤 ──────────────────────────────────────────────────────────────────────

export function filterActive(f: Filter): boolean {
  return f.query.trim() !== '' || f.errOnly || f.tool !== 'all'
}

/** 对模型应用过滤（原地更新 matchSelf / visible），返回可见节点数 */
export function applyFilter(model: Model, f: Filter): { shown: number; total: number } {
  const q = f.query.trim().toLowerCase()
  const active = filterActive(f)
  let shown = 0

  const visit = (n: TreeNode): boolean => {
    let self: boolean
    if (n.kind === 'tool') {
      self = (!f.errOnly || n.isError)
        && (f.tool === 'all' || n.toolName === f.tool)
        && (q === '' || n.searchText.includes(q))
    } else {
      self = !f.errOnly && f.tool === 'all' && (q === '' || n.searchText.includes(q))
    }
    n.matchSelf = self
    let childVisible = false
    for (const c of n.children) {
      if (visit(c)) childVisible = true
    }
    n.visible = !active || self || childVisible
    return n.visible
  }

  for (const turn of model.turns) {
    let any = false
    for (const r of turn.roots) if (visit(r)) any = true
    turn.visible = !active ? turn.roots.length > 0 || turn.prompt !== '' : any
  }

  const countVisible = (n: TreeNode): void => {
    if (!n.visible) return
    shown++
    for (const c of n.children) countVisible(c)
  }
  for (const turn of model.turns) {
    if (!turn.visible) continue
    for (const r of turn.roots) countVisible(r)
  }

  return { shown, total: model.nodeTotal }
}
