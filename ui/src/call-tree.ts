// call-tree.ts — 调用树（时间轴树形视图）
//
// 数据源：整段会话的消息（get_tree_messages 一次拉全量，含子代理线程），在渲染层构建
//   轮次(turn) → 助手节点 → 工具节点 → 子代理节点 的树，
// 再按「时间列 + 轨道列（每层一列，带 ├─ / └─ 连线）+ 内容列」渲染。
//
// 特性：轮次折叠、关键词高亮、仅失败 / 按工具过滤、工具耗时与统计、
//       点击节点跳回消息视图。

import { invoke } from '@tauri-apps/api/core'
import { classifyMessage } from './pure.ts'
import { DISPLAY_TZ } from './message-render.ts'
import type { ViewMessage } from './session-view.ts'
import { t } from './i18n.ts'

interface MessagePageDto {
  messages: ViewMessage[]
  cursor: string | null
  hasMore: boolean
  totalCount?: number
}

interface Usage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
}

/** 宿主（app.ts）提供的会话上下文与跳转能力 */
export interface CallTreeHost {
  getSessionId(): string | null
  getLastModified(sid: string): number
  jumpToMessage(uuid: string): void
}

/** 单次拉取的消息上限（超大会话只取尾部，避免渲染层内存爆掉） */
const MAX_MESSAGES = 20_000

/** 消息缓存有效期：子代理运行期间只有 agent-*.jsonl 在变，父文件 mtime 不动 */
const TREE_CACHE_TTL = 5_000

/** 工具统计面板默认只显示调用次数最多的前 N 种工具（首屏压缩）*/
const STATS_TOP = 5

/**
 * 时间戳可信区间：2001-09-09 ~ 2096-10-02（毫秒）。
 * JSONL 里有些条目没有 timestamp（Rust 侧解析成 0），也有秒级时间戳的来源；
 * 这两类都不参与耗时计算，否则会算出「现在 − 1970」这种天文数字。
 */
function isPlausibleTs(ms: number): boolean {
  return ms > 1_000_000_000_000 && ms < 4_100_000_000_000
}

/** 工具耗时：调用与结果两端都要有可信时间戳，否则记为未知（0） */
function toolDuration(callTs: number, resultTs: number): number {
  if (!isPlausibleTs(callTs) || !isPlausibleTs(resultTs) || resultTs <= callTs) return 0
  return resultTs - callTs
}

// ── 模型 ────────────────────────────────────────────────────────────────────

type NodeKind = 'assistant' | 'tool' | 'subagent' | 'sys'

interface TreeNode {
  kind: NodeKind
  /** 点击跳转的目标消息 uuid */
  uuid: string
  ts: number
  /** 自身耗时（工具 = 调用→结果；助手 = 距上一事件）；0 表示未知 */
  durMs: number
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

interface Turn {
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
  /** 工具调用序列（用于头部迷你条） */
  strip: Array<{ dur: number; err: boolean }>
  visible: boolean
}

interface ToolStat {
  name: string
  count: number
  totalMs: number
  errCount: number
}

interface Model {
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

interface Filter {
  query: string
  errOnly: boolean
  tool: string
}

// ── 工具图标（内联 SVG，避免 emoji 跨字体错位）─────────────────────────────

const ICONS: Record<string, string> = {
  terminal: '<path d="M3 4.5h10v7H3z"/><path d="M5.5 7l1.8 1.5-1.8 1.5M9 10.2h2.5"/>',
  file: '<path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/>',
  pencil: '<path d="M3 13l.8-3.2 7-7L13.2 5l-7 7z"/><path d="M9.6 4l2.2 2.2"/>',
  search: '<circle cx="7" cy="7" r="3.8"/><path d="M10 10l3.2 3.2"/>',
  globe: '<circle cx="8" cy="8" r="5.5"/><path d="M2.5 8h11M8 2.5c1.8 1.8 1.8 9.2 0 11M8 2.5c-1.8 1.8-1.8 9.2 0 11"/>',
  bot: '<rect x="3" y="5" width="10" height="7.5" rx="2"/><path d="M8 2.5V5M6 8.5v.01M10 8.5v.01"/>',
  check: '<rect x="2.5" y="2.5" width="11" height="11" rx="2"/><path d="M5 8.2l2 2 4-4.2"/>',
  spark: '<path d="M8 2l1.6 3.9L13.5 7.5 9.6 9.1 8 13l-1.6-3.9L2.5 7.5l3.9-1.6z"/>',
  chat: '<path d="M2.5 3.5h11v7.5H7l-3 2.8v-2.8H2.5z"/>',
  gear: '<circle cx="8" cy="8" r="2.2"/><path d="M8 2v2M8 12v2M2 8h2M12 8h2M3.8 3.8l1.4 1.4M10.8 10.8l1.4 1.4M12.2 3.8l-1.4 1.4M5.2 10.8l-1.4 1.4"/>',
  user: '<circle cx="8" cy="5.5" r="2.6"/><path d="M3 13.5c.6-2.6 2.6-4 5-4s4.4 1.4 5 4"/>',
}

function iconKeyForTool(name: string): string {
  const n = name.toLowerCase()
  if (n.includes('bash') || n.includes('shell') || n.includes('cmd') || n.includes('terminal')) return 'terminal'
  if (n.includes('write')) return 'pencil'
  if (n.includes('read') || n.includes('notebook') || n.includes('file')) return 'file'
  if (n.includes('edit') || n.includes('patch')) return 'pencil'
  if (n.includes('search') || n.includes('grep') || n.includes('glob')) return 'search'
  if (n.includes('web') || n.includes('fetch') || n.includes('http')) return 'globe'
  if (n.includes('agent') || n.includes('sub') || n.includes('workflow')) return 'bot'
  if (n.includes('todo') || n.includes('task')) return 'check'
  if (n.includes('skill')) return 'spark'
  if (n.includes('ask') || n.includes('message')) return 'chat'
  return 'gear'
}

function svgIcon(key: string, cls: string): string {
  const body = ICONS[key] ?? ICONS['gear']!
  return `<svg class="${cls}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`
}

// ── 格式化 ──────────────────────────────────────────────────────────────────

const tsFmt = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: DISPLAY_TZ,
})
const dateFmt = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', timeZone: DISPLAY_TZ,
})

function fmtTs(ms: number): string {
  return ms > 0 ? tsFmt.format(new Date(ms)) : ''
}

function fmtDate(ms: number): string {
  return ms > 0 ? dateFmt.format(new Date(ms)).replace(/\//g, '-') : ''
}

export function fmtDur(ms: number): string {
  if (ms <= 0) return ''
  if (ms < 1000) return `${String(Math.round(ms))}ms`
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(1)}s`
  const m = Math.floor(s / 60)
  const rest = Math.round(s % 60)
  if (m < 60) return `${String(m)}m${String(rest).padStart(2, '0')}s`
  return `${String(Math.floor(m / 60))}h${String(m % 60).padStart(2, '0')}m`
}

function fmtTok(n: number): string {
  if (n <= 0) return '0'
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}

/** 去掉 content 里的工具块标记，只留正文 */
function stripTools(s: string): string {
  // 三种块各自要求配对闭合标签，避免载荷里出现的 ⟪/xxx⟫ 提前截断
  return s
    .replace(/⟪think⟫[\s\S]*?⟪\/think⟫|⟪tool:[^⟫]*⟫[\s\S]*?⟪\/tool⟫|⟪result⟫[\s\S]*?⟪\/result⟫/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

function tokenOf(m: ViewMessage): { in: number; out: number } | null {
  const extra = (m as unknown as Record<string, unknown>)['extra'] as Record<string, unknown> | undefined
  const u = extra?.['tokenUsage'] as { inputTokens?: number; outputTokens?: number } | undefined
  if (!u) return null
  const i = u.inputTokens ?? 0
  const o = u.outputTokens ?? 0
  return i + o > 0 ? { in: i, out: o } : null
}

// ── 模型构建 ────────────────────────────────────────────────────────────────

function buildModel(msgs: ViewMessage[], truncated: boolean): Model {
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
      strip: [],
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
      label: t('calltree_assistant'),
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
          label: sm.type === 'assistant' ? t('calltree_subagent') : t('calltree_subagent_result'),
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
      cur.strip.push({ dur: durMs, err: toolNode.isError })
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

// ── 过滤 ────────────────────────────────────────────────────────────────────

function filterActive(f: Filter): boolean {
  return f.query.trim() !== '' || f.errOnly || f.tool !== 'all'
}

function applyFilter(model: Model, f: Filter): { shown: number; total: number } {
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

  // 统计可见节点数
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

// ── DOM 小工具 ──────────────────────────────────────────────────────────────

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  if (cls !== '') e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}

/** 写入文本并高亮关键词命中片段 */
function fillHighlighted(target: HTMLElement, text: string, q: string): void {
  target.textContent = ''
  if (q === '') { target.textContent = text; return }
  const lower = text.toLowerCase()
  let i = 0
  let idx = lower.indexOf(q, i)
  while (idx !== -1) {
    if (idx > i) target.appendChild(document.createTextNode(text.slice(i, idx)))
    const mark = el('mark', 'tl-hl', text.slice(idx, idx + q.length))
    target.appendChild(mark)
    i = idx + q.length
    idx = lower.indexOf(q, i)
  }
  if (i < text.length) target.appendChild(document.createTextNode(text.slice(i)))
}

// ── 主入口 ──────────────────────────────────────────────────────────────────

export interface CallTreeController {
  /** force=true 时丢弃缓存重新拉取（会话文件已变化时用） */
  render(force?: boolean): void
}

export function createCallTree(area: HTMLElement, host: CallTreeHost): CallTreeController {
  const msgCache = new Map<string, { lastModified: number; fetchedAt: number; msgs: ViewMessage[]; truncated: boolean }>()
  const usageCache = new Map<string, { lastModified: number; usage: Usage }>()

  let model: Model | null = null
  let modelSid: string | null = null
  const filter: Filter = { query: '', errOnly: false, tool: 'all' }
  const expanded = new Set<number>()
  let sysExpanded = false
  let statsOpen = true
  let statsAll = false
  let seq = 0
  let appendToken = 0

  // shell 内的可变引用（模型重载后重建）
  let timelineEl: HTMLElement | null = null
  let countEl: HTMLElement | null = null
  let searchInput: HTMLInputElement | null = null
  let toolSelect: HTMLSelectElement | null = null
  let errBtn: HTMLButtonElement | null = null
  let statsBody: HTMLElement | null = null

  // ── 数据加载 ──
  async function loadMessages(sid: string, lastModified: number): Promise<{ msgs: ViewMessage[]; truncated: boolean }> {
    const hit = msgCache.get(sid)
    if (hit && hit.lastModified === lastModified && Date.now() - hit.fetchedAt < TREE_CACHE_TTL) {
      return { msgs: hit.msgs, truncated: hit.truncated }
    }
    // 先探一次拿总数，再一次性拉全量（分页拉每次都要重解析整份 JSONL，更慢）。
    // 用 get_tree_messages：它按 toolUseResult.agentId 把 agent-*.jsonl 的子代理线程
    // 挂到对应工具调用下 —— 只读主文件的话子代理永远挂不上（子代理记录在独立文件里，
    // 且没有 parentToolUseId）
    const probe = await invoke<MessagePageDto>('get_tree_messages', { sessionId: sid, count: 1 })
    const total = probe.totalCount ?? probe.messages.length
    const want = Math.min(total, MAX_MESSAGES)
    // 探测页可能带子代理消息，必须只按「父消息条数」比较，
    // 否则会把探测页当成整页接受、丢掉其余父消息
    const probeMain = probe.messages.filter((m) => m.sidechain !== true).length
    const page = want <= probeMain
      ? probe
      : await invoke<MessagePageDto>('get_tree_messages', { sessionId: sid, count: want })
    const msgs = page.messages
    // 用 want 判断截断：合并子代理后 msgs.length 可能大于 total
    const truncated = total > want
    msgCache.set(sid, { lastModified, fetchedAt: Date.now(), msgs, truncated })
    return { msgs, truncated }
  }

  function loadUsage(sid: string, lastModified: number): Promise<Usage | null> {
    const hit = usageCache.get(sid)
    if (hit && hit.lastModified === lastModified) return Promise.resolve(hit.usage)
    return invoke<Usage>('get_usage', { sessionId: sid }).then((u) => {
      usageCache.set(sid, { lastModified, usage: u })
      return u
    }).catch(() => null)
  }

  // ── 渲染：整体骨架 ──
  function render(force = false): void {
    const token = ++seq
    area.innerHTML = ''
    timelineEl = null
    model = null
    modelSid = host.getSessionId()

    if (modelSid === null) {
      area.appendChild(el('div', 'msg-loading', t('calltree_no_session')))
      return
    }
    const sid = modelSid
    const lastModified = host.getLastModified(sid)
    if (force) {
      msgCache.delete(sid)
      usageCache.delete(sid)
    }

    const loading = el('div', 'tl-loading')
    loading.appendChild(el('span', 'tl-spinner'))
    loading.appendChild(el('span', 'tl-loading-text', t('calltree_loading_all')))
    area.appendChild(loading)

    void loadMessages(sid, lastModified).then(({ msgs, truncated }) => {
      if (token !== seq) return
      if (msgs.length === 0) {
        area.innerHTML = `<div class="empty-state"><div class="hint">${t('calltree_empty')}</div><div class="empty-state-sub">${t('calltree_empty_sub')}</div></div>`
        return
      }
      model = buildModel(msgs, truncated)
      modelSid = sid
      expanded.clear()
      if (model.turns.length > 0) expanded.add(model.turns[model.turns.length - 1]!.index)
      if (filter.tool !== 'all' && !model.toolStats.some((s) => s.name === filter.tool)) filter.tool = 'all'
      renderShell(sid, lastModified)
    }).catch(() => {
      if (token !== seq) return
      area.innerHTML = `<div class="msg-error">${t('loading_failed')}</div>`
    })
  }

  function renderShell(sid: string, lastModified: number): void {
    if (model === null) return
    area.innerHTML = ''
    area.appendChild(buildToolbar())
    area.appendChild(buildOverview(sid, lastModified))
    if (model.toolStats.length > 0) area.appendChild(buildStats())
    if (model.sysMsgs.length > 0) area.appendChild(buildSysGroup())
    timelineEl = el('div', 'tl-timeline')
    area.appendChild(timelineEl)
    refresh()
  }

  // ── 工具条 ──
  function buildToolbar(): HTMLElement {
    const bar = el('div', 'tl-toolbar')

    const searchWrap = el('label', 'tl-search')
    searchWrap.innerHTML = svgIcon('search', 'tl-search-icon')
    searchInput = document.createElement('input')
    searchInput.type = 'text'
    searchInput.placeholder = t('calltree_search_placeholder')
    searchInput.value = filter.query
    searchInput.autocomplete = 'off'
    let timer: ReturnType<typeof setTimeout> | null = null
    searchInput.addEventListener('input', () => {
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => {
        filter.query = searchInput?.value ?? ''
        refresh()
      }, 160)
    })
    searchWrap.appendChild(searchInput)
    bar.appendChild(searchWrap)

    errBtn = document.createElement('button')
    errBtn.type = 'button'
    errBtn.className = 'tl-btn tl-btn-err'
    errBtn.textContent = t('calltree_filter_errors')
    errBtn.classList.toggle('active', filter.errOnly)
    errBtn.addEventListener('click', () => {
      filter.errOnly = !filter.errOnly
      errBtn?.classList.toggle('active', filter.errOnly)
      refresh()
    })
    bar.appendChild(errBtn)

    toolSelect = document.createElement('select')
    toolSelect.className = 'tl-select'
    toolSelect.title = t('calltree_filter_tool')
    const optAll = document.createElement('option')
    optAll.value = 'all'
    optAll.textContent = `${t('calltree_filter_tool')}：${t('calltree_filter_all')}`
    toolSelect.appendChild(optAll)
    for (const s of model?.toolStats ?? []) {
      const opt = document.createElement('option')
      opt.value = s.name
      opt.textContent = `${s.name} (${String(s.count)})`
      toolSelect.appendChild(opt)
    }
    toolSelect.value = filter.tool
    toolSelect.addEventListener('change', () => {
      filter.tool = toolSelect?.value ?? 'all'
      syncStatsActive()
      refresh()
    })
    bar.appendChild(toolSelect)

    const expandAll = el('button', 'tl-btn', t('calltree_expand_all'))
    expandAll.addEventListener('click', () => {
      if (model === null) return
      for (const turn of model.turns) expanded.add(turn.index)
      refresh()
    })
    bar.appendChild(expandAll)

    const collapseAll = el('button', 'tl-btn', t('calltree_collapse_all'))
    collapseAll.addEventListener('click', () => {
      expanded.clear()
      refresh()
    })
    bar.appendChild(collapseAll)

    const refreshBtn = el('button', 'tl-btn tl-btn-icon')
    refreshBtn.innerHTML = svgIcon('gear', 'tl-ico')
    refreshBtn.title = t('calltree_refresh')
    refreshBtn.addEventListener('click', () => { render(true) })
    bar.appendChild(refreshBtn)

    countEl = el('span', 'tl-count')
    bar.appendChild(countEl)

    return bar
  }

  // ── 概览（单行 KPI）+ Token 分布 ──
  function buildOverview(sid: string, lastModified: number): HTMLElement {
    const m = model
    const wrap = el('div', 'tl-overview')
    if (m === null) return wrap

    const kpis = el('div', 'tl-kpis')
    const kpi = (value: string, label: string, cls: string): HTMLElement => {
      const c = el('div', `tl-kpi ${cls}`)
      c.appendChild(el('span', 'tl-kpi-val', value))
      c.appendChild(el('span', 'tl-kpi-lbl', label))
      kpis.appendChild(c)
      return c
    }
    kpi(String(m.turns.length), t('calltree_stat_turns'), 'accent')
    kpi(String(m.totalTools), t('calltree_stat_tools'), '')
    kpi(String(m.totalErrors), t('calltree_stat_errors'), m.totalErrors > 0 ? 'err' : 'dim')
    kpi(fmtDur(m.totalDurMs) || '—', t('calltree_stat_duration'), '')
    kpi(String(m.msgCount), t('calltree_stat_messages'), '')
    const tokKpi = kpi('…', t('calltree_stat_tokens'), 'tok')
    wrap.appendChild(kpis)

    const tokBar = el('div', 'tl-tokbar')
    wrap.appendChild(tokBar)

    void loadUsage(sid, lastModified).then((u) => {
      if (u === null) {
        tokKpi.querySelector('.tl-kpi-val')!.textContent = '—'
        tokBar.remove()
        return
      }
      const total = u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheCreationTokens
      tokKpi.querySelector('.tl-kpi-val')!.textContent = fmtTok(total)
      tokBar.innerHTML = ''
      const track = el('div', 'tl-tokbar-track')
      const segs: Array<[string, number, string]> = [
        ['in', u.inputTokens, t('calltree_input')],
        ['out', u.outputTokens, t('calltree_output')],
        ['cr', u.cacheReadTokens, t('calltree_cache_read')],
        ['cw', u.cacheCreationTokens, t('calltree_cache_write')],
      ]
      for (const [cls, n, lbl] of segs) {
        if (n <= 0) continue
        const seg = el('div', `tl-tokseg tl-tokseg-${cls}`)
        seg.style.width = `${(total > 0 ? n / total * 100 : 0).toFixed(2)}%`
        seg.title = `${lbl}: ${fmtTok(n)}`
        track.appendChild(seg)
      }
      tokBar.appendChild(track)
      const leg = el('div', 'tl-tokleg')
      for (const [cls, n, lbl] of segs) {
        if (n <= 0) continue
        const item = el('span', 'tl-tokleg-item')
        item.appendChild(el('span', `tl-tokdot tl-tokdot-${cls}`))
        item.appendChild(el('span', 'tl-toklbl', lbl))
        item.appendChild(el('span', 'tl-tokval', fmtTok(n)))
        leg.appendChild(item)
      }
      const sum = el('span', 'tl-tokleg-item tl-tokleg-total')
      sum.appendChild(el('span', 'tl-toklbl', t('calltree_total')))
      sum.appendChild(el('span', 'tl-tokval', fmtTok(total)))
      leg.appendChild(sum)
      tokBar.appendChild(leg)
    })

    if (m.truncated) {
      wrap.appendChild(el('div', 'tl-note', t('calltree_truncated', { n: MAX_MESSAGES })))
    }
    return wrap
  }

  // ── 工具统计面板 ──
  function buildStats(): HTMLElement {
    const m = model
    const panel = el('div', 'tl-panel')
    const head = el('button', 'tl-panel-head')
    head.type = 'button'
    const chev = el('span', 'tl-chev', statsOpen ? '▾' : '▸')
    head.appendChild(chev)
    head.appendChild(el('span', 'tl-panel-title', t('calltree_stats_title')))
    if (m) {
      head.appendChild(el('span', 'tl-panel-sub',
        t('calltree_stats_sub', { kinds: m.toolStats.length, calls: m.totalTools })))
    }
    panel.appendChild(head)

    const body = el('div', 'tl-panel-body')
    statsBody = body
    const colHead = el('div', 'tl-stat-row tl-stat-head')
    colHead.appendChild(el('span', 'tl-stat-name', t('calltree_col_tool')))
    colHead.appendChild(el('span', 'tl-stat-bar'))
    colHead.appendChild(el('span', 'tl-stat-num', t('calltree_col_count')))
    colHead.appendChild(el('span', 'tl-stat-num', t('calltree_col_total')))
    colHead.appendChild(el('span', 'tl-stat-num', t('calltree_col_avg')))
    colHead.appendChild(el('span', 'tl-stat-num', t('calltree_col_err')))
    body.appendChild(colHead)
    const stats = m?.toolStats ?? []
    const maxCount = stats[0]?.count ?? 1
    stats.forEach((s, i) => {
      const row = el('button', 'tl-stat-row')
      row.type = 'button'
      row.dataset['tool'] = s.name
      if (i >= STATS_TOP) row.classList.add('tl-stat-extra')
      row.title = t('calltree_filter_by_tool')
      const name = el('span', 'tl-stat-name')
      name.innerHTML = svgIcon(iconKeyForTool(s.name), 'tl-ico')
      name.appendChild(el('span', 'tl-stat-name-text', s.name))
      row.appendChild(name)

      const barWrap = el('span', 'tl-stat-bar')
      const bar = el('span', 'tl-stat-bar-fill')
      bar.style.width = `${Math.max(4, Math.round(s.count / maxCount * 100))}%`
      barWrap.appendChild(bar)
      row.appendChild(barWrap)

      row.appendChild(el('span', 'tl-stat-num', t('calltree_calls', { n: s.count })))
      row.appendChild(el('span', 'tl-stat-num', fmtDur(s.totalMs) || '—'))
      row.appendChild(el('span', 'tl-stat-num dim', fmtDur(Math.round(s.totalMs / s.count)) || '—'))
      row.appendChild(el('span', `tl-stat-num${s.errCount > 0 ? ' err' : ' dim'}`, s.errCount > 0 ? String(s.errCount) : '·'))
      row.addEventListener('click', () => {
        filter.tool = filter.tool === s.name ? 'all' : s.name
        if (toolSelect) toolSelect.value = filter.tool
        syncStatsActive()
        refresh()
      })
      body.appendChild(row)
    })
    if (stats.length > STATS_TOP) {
      const more = el('button', 'tl-stat-more')
      more.type = 'button'
      more.addEventListener('click', () => {
        statsAll = !statsAll
        syncStatsActive()
      })
      body.appendChild(more)
    }
    body.style.display = statsOpen ? '' : 'none'
    panel.appendChild(body)

    head.addEventListener('click', () => {
      statsOpen = !statsOpen
      chev.textContent = statsOpen ? '▾' : '▸'
      body.style.display = statsOpen ? '' : 'none'
    })
    syncStatsActive()
    return panel
  }

  /** 同步统计面板：高亮当前过滤工具 + 控制 Top N 之外行的显隐 */
  function syncStatsActive(): void {
    if (statsBody === null) return
    let total = 0
    for (const row of Array.from(statsBody.querySelectorAll<HTMLElement>('.tl-stat-row'))) {
      const tool = row.dataset['tool']
      if (tool === undefined) continue // 表头行
      total++
      const active = tool === filter.tool
      row.classList.toggle('active', active)
      row.style.display = (statsAll || active || !row.classList.contains('tl-stat-extra')) ? '' : 'none'
    }
    const more = statsBody.querySelector<HTMLElement>('.tl-stat-more')
    if (more !== null) {
      more.textContent = statsAll
        ? t('calltree_stats_less', { n: STATS_TOP })
        : t('calltree_stats_more', { n: total })
    }
  }

  // ── 系统注入分组 ──
  function buildSysGroup(): HTMLElement {
    const msgs = model?.sysMsgs ?? []
    const wrap = el('div', 'tl-turn tl-turn-sys')
    const head = el('button', 'tl-turn-head')
    head.type = 'button'
    const chev = el('span', 'tl-chev', sysExpanded ? '▾' : '▸')
    head.appendChild(chev)
    head.appendChild(el('span', 'tl-turn-idx sys', 'SYS'))
    head.appendChild(el('span', 'tl-turn-prompt', t('calltree_sys_group', { n: msgs.length })))
    wrap.appendChild(head)

    const body = el('div', 'tl-turn-body')
    body.style.display = sysExpanded ? '' : 'none'
    if (sysExpanded) fillSysBody(body)
    wrap.appendChild(body)

    head.addEventListener('click', () => {
      sysExpanded = !sysExpanded
      chev.textContent = sysExpanded ? '▾' : '▸'
      if (sysExpanded && body.childElementCount === 0) fillSysBody(body)
      body.style.display = sysExpanded ? '' : 'none'
    })
    return wrap
  }

  function fillSysBody(body: HTMLElement): void {
    const msgs = model?.sysMsgs ?? []
    const nodes: TreeNode[] = msgs.map((m, i) => {
      const text = oneLine(m.content)
      return {
        kind: 'sys',
        uuid: m.uuid,
        ts: m.timestamp,
        durMs: 0,
        label: `${t('calltree_system')} ${String(i + 1)}/${String(msgs.length)}`,
        text: m.content,
        resultText: '',
        toolName: '',
        isError: false,
        pending: false,
        tokens: null,
        children: [],
        searchText: text.toLowerCase(),
        matchSelf: false,
        visible: true,
      }
    })
    renderNodes(body, nodes, 0, [])
  }

  // ── 时间轴（按当前折叠/过滤状态重建）──
  function refresh(): void {
    if (model === null || timelineEl === null) return
    const { shown, total } = applyFilter(model, filter)
    if (countEl) {
      countEl.textContent = filterActive(filter)
        ? t('calltree_showing', { a: shown, b: total })
        : t('calltree_nodes', { n: total })
    }

    const token = ++appendToken
    timelineEl.innerHTML = ''
    const turns = model.turns.filter((x) => x.visible)
    if (turns.length === 0) {
      timelineEl.appendChild(el('div', 'tl-empty', t('calltree_no_match')))
      return
    }
    let i = 0
    let lastDate = ''
    const step = (): void => {
      if (token !== appendToken || timelineEl === null) return
      const frag = document.createDocumentFragment()
      let budget = 400
      while (i < turns.length && budget > 0) {
        const turn = turns[i]!
        const d = fmtDate(turn.startTs)
        if (d !== '' && d !== lastDate) {
          lastDate = d
          frag.appendChild(el('div', 'tl-date-divider', d))
        }
        frag.appendChild(buildTurn(turn))
        budget -= Math.max(20, turn.nodeCount)
        i++
      }
      timelineEl.appendChild(frag)
      if (i < turns.length) requestAnimationFrame(step)
    }
    step()
  }

  function buildTurn(turn: Turn): HTMLElement {
    const wrap = el('div', 'tl-turn')
    const open = filterActive(filter) || expanded.has(turn.index)

    const head = el('button', 'tl-turn-head')
    head.type = 'button'
    head.setAttribute('aria-expanded', open ? 'true' : 'false')
    const chev = el('span', 'tl-chev', open ? '▾' : '▸')
    head.appendChild(chev)
    head.appendChild(el('span', 'tl-turn-idx', `#${String(turn.index)}`))

    const prompt = el('span', 'tl-turn-prompt')
    fillHighlighted(prompt, turn.prompt || t('calltree_no_prompt'), filter.query.trim().toLowerCase())
    head.appendChild(prompt)

    const meta = el('span', 'tl-turn-meta')
    if (turn.startTs > 0) meta.appendChild(el('span', 'tl-chip time', fmtTs(turn.startTs)))
    if (turn.toolCount > 0) meta.appendChild(el('span', 'tl-chip', t('calltree_calls', { n: turn.toolCount })))
    if (turn.errCount > 0) meta.appendChild(el('span', 'tl-chip err', t('calltree_errors_n', { n: turn.errCount })))
    if (turn.durMs > 0) meta.appendChild(el('span', 'tl-chip', fmtDur(turn.durMs)))
    if (turn.inTok + turn.outTok > 0) {
      meta.appendChild(el('span', 'tl-chip dim', `↑${fmtTok(turn.inTok)} ↓${fmtTok(turn.outTok)}`))
    }
    head.appendChild(meta)
    wrap.appendChild(head)

    // 工具序列迷你条：一格一次调用，宽度随耗时，失败标红
    if (turn.strip.length > 0) {
      const strip = el('div', 'tl-strip')
      strip.title = t('calltree_strip_title')
      const items = turn.strip.slice(0, 160)
      for (const s of items) {
        const seg = el('span', `tl-strip-seg${s.err ? ' err' : ''}`)
        const w = s.dur > 0 && model !== null && model.maxToolDurMs > 0
          ? Math.sqrt(s.dur / model.maxToolDurMs)
          : 0.15
        seg.style.flexGrow = String(Math.max(0.08, w))
        strip.appendChild(seg)
      }
      if (turn.strip.length > items.length) {
        const rest = el('span', 'tl-strip-seg rest')
        rest.style.flexGrow = '0.5'
        strip.appendChild(rest)
      }
      wrap.appendChild(strip)
    }

    const body = el('div', 'tl-turn-body')
    if (open) {
      renderNodes(body, turn.roots.filter((r) => r.visible), 0, [])
    } else {
      body.style.display = 'none'
      body.appendChild(el('div', 'tl-collapsed-hint', t('calltree_turn_collapsed', { n: turn.nodeCount })))
    }
    wrap.appendChild(body)

    head.addEventListener('click', () => {
      const isClosed = body.style.display === 'none'
      if (isClosed) {
        expanded.add(turn.index)
        if (body.querySelector('.tl-collapsed-hint') !== null || body.childElementCount === 0) {
          body.innerHTML = ''
          renderNodes(body, turn.roots.filter((r) => r.visible), 0, [])
        }
        body.style.display = ''
      } else {
        expanded.delete(turn.index)
        body.style.display = 'none'
        if (body.childElementCount === 0 || body.querySelector('.tl-collapsed-hint') !== null) {
          body.innerHTML = ''
          body.appendChild(el('div', 'tl-collapsed-hint', t('calltree_turn_collapsed', { n: turn.nodeCount })))
        }
      }
      chev.textContent = isClosed ? '▾' : '▸'
      head.setAttribute('aria-expanded', isClosed ? 'true' : 'false')
    })

    return wrap
  }

  // ── 行渲染（轨道列 + 内容列）──
  function renderNodes(container: HTMLElement, nodes: TreeNode[], depth: number, ancCont: boolean[]): void {
    const vis = nodes.filter((n) => n.visible)
    vis.forEach((n, i) => {
      const hasPrev = i > 0
      const hasNext = i < vis.length - 1
      const kids = n.children.filter((c) => c.visible)
      container.appendChild(buildRow(n, depth, hasPrev, hasNext, kids.length > 0, ancCont))
      if (kids.length > 0) renderNodes(container, kids, depth + 1, [...ancCont, hasNext])
    })
  }

  function buildRow(
    node: TreeNode, depth: number, hasPrev: boolean, hasNext: boolean, hasKids: boolean, ancCont: boolean[],
  ): HTMLElement {
    const row = el('div', `tl-row tl-row-${node.kind}${node.isError ? ' tl-err' : ''}${node.matchSelf && filterActive(filter) ? ' tl-hit' : ''}`)

    const time = el('div', 'tl-time', depth === 0 ? fmtTs(node.ts) : '')
    row.appendChild(time)

    // 祖先列：直接父列画到本行拐角，更深层祖先仅在还有后续兄弟时贯穿
    for (let i = 0; i < depth; i++) {
      const col = el('div', 'tl-col')
      const cont = ancCont[i] === true
      if (i === depth - 1) col.dataset['v'] = cont ? 'full' : 'top'
      else col.dataset['v'] = cont ? 'full' : 'none'
      row.appendChild(col)
    }

    // 本节点列：拐角 + 上/下竖线
    const own = el('div', 'tl-col')
    const top = hasPrev
    const bottom = hasNext || hasKids
    own.dataset['v'] = top && bottom ? 'full' : top ? 'top' : bottom ? 'bot' : 'none'
    if (depth > 0) own.dataset['elbow'] = '1'
    own.appendChild(el('span', `tl-dot tl-dot-${node.isError ? 'err' : node.kind}`))
    row.appendChild(own)

    row.appendChild(buildContent(node))

    row.addEventListener('click', () => { host.jumpToMessage(node.uuid) })
    return row
  }

  function buildContent(node: TreeNode): HTMLElement {
    const c = el('div', 'tl-c')
    const q = filter.query.trim().toLowerCase()

    const main = el('div', 'tl-main')
    const icoKey = node.kind === 'tool' ? iconKeyForTool(node.toolName)
      : node.kind === 'assistant' ? 'spark'
      : node.kind === 'subagent' ? 'bot' : 'gear'
    const ico = el('span', `tl-ico-wrap tl-ico-${node.kind}`)
    ico.innerHTML = svgIcon(icoKey, 'tl-ico')
    main.appendChild(ico)

    const label = el('span', `tl-label tl-label-${node.kind}`)
    fillHighlighted(label, node.label, q)
    main.appendChild(label)

    if (node.kind === 'tool') {
      if (node.text !== '') {
        const arg = el('span', 'tl-arg')
        fillHighlighted(arg, node.text, q)
        main.appendChild(arg)
      }
    } else if (node.text !== '') {
      const text = el('span', 'tl-text')
      fillHighlighted(text, oneLine(node.text), q)
      main.appendChild(text)
    }

    main.appendChild(el('span', 'tl-spacer'))

    // 右侧指标
    if (node.kind === 'tool') {
      if (node.durMs > 0 && model !== null && model.maxToolDurMs > 0) {
        const chip = el('span', 'tl-dur')
        const bar = el('span', 'tl-dur-bar')
        const fill = el('span', 'tl-dur-fill')
        fill.style.width = `${String(Math.max(4, Math.round(Math.sqrt(node.durMs / model.maxToolDurMs) * 100)))}%`
        bar.appendChild(fill)
        chip.appendChild(bar)
        chip.appendChild(el('span', 'tl-dur-val', fmtDur(node.durMs)))
        main.appendChild(chip)
      }
      if (node.isError) main.appendChild(el('span', 'tl-badge err', t('calltree_status_err')))
      else if (node.pending) main.appendChild(el('span', 'tl-badge warn', t('calltree_pending')))
      else if (node.durMs > 0) main.appendChild(el('span', 'tl-badge ok', t('calltree_status_ok')))
    } else {
      if (node.durMs > 0) main.appendChild(el('span', 'tl-meta', fmtDur(node.durMs)))
      if (node.tokens) {
        main.appendChild(el('span', 'tl-meta', `↑${fmtTok(node.tokens.in)} ↓${fmtTok(node.tokens.out)}`))
      }
    }

    const jump = el('span', 'tl-jump')
    jump.innerHTML = svgIcon('chat', 'tl-ico')
    jump.title = t('calltree_jump')
    main.appendChild(jump)
    c.appendChild(main)

    // 第二行：工具结果 / 可展开正文
    if (node.kind === 'tool' && node.resultText !== '') {
      const res = el('div', 'tl-res')
      res.appendChild(el('span', 'tl-res-arrow', '→'))
      const resText = el('span', 'tl-res-text')
      fillHighlighted(resText, node.resultText, q)
      res.appendChild(resText)
      c.appendChild(res)
    }

    if (node.kind !== 'tool' && node.text.length > 180) {
      const full = el('div', 'tl-full')
      full.textContent = node.text.slice(0, 2000) + (node.text.length > 2000 ? '\n…' : '')
      full.style.display = 'none'
      c.appendChild(full)
      const toggle = el('button', 'tl-more', t('calltree_expand'))
      toggle.type = 'button'
      toggle.addEventListener('click', (e) => {
        e.stopPropagation()
        const open = full.style.display === 'none'
        full.style.display = open ? '' : 'none'
        toggle.textContent = open ? t('calltree_collapse') : t('calltree_expand')
      })
      c.appendChild(toggle)
    }

    return c
  }

  return { render }
}
