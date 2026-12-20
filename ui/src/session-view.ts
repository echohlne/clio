// session-view.ts — SessionViewState 状态机（设计文档 §3）
// 只含状态结构与纯状态操作，无 DOM / window / Electron 依赖，可单元测试。
// DOM 渲染留在 app.ts；本模块只回答"状态现在是什么、如何变更"。

// ── 消息形状（与 app.ts 的 MessageDto / preload 的 DTO 结构一致）──────────────

export interface ToolCallDto {
  id: string
  name: string
  summary: string
}

export interface ToolResultDto {
  toolUseId: string
  isError: boolean
  summary: string
}

export interface ViewMessage {
  uuid: string
  sessionId: string
  type: 'user' | 'assistant' | 'system'
  content: string
  parentToolUseId: string | null
  parentUuid?: string | null
  sidechain?: boolean
  toolCalls?: ToolCallDto[]
  toolResults?: ToolResultDto[]
  timestamp: number
  origin: string | null
}

// ── SessionViewState（设计文档 §3.1）────────────────────────────────────────

export interface SessionViewState {
  sessionId: string

  // 消息窗口
  messages: ViewMessage[]   // 当前展示的消息（从旧到新有序）
  headOffset: number       // messages[0] 在 JSONL 中的绝对 index
  totalCount: number       // JSONL 消息总数（getLastMessages 返回）
  hasOlder: boolean        // headOffset > 0 或 server 报告还有更早消息
  tailAnchorUuid: string | null  // 尾部锚点：增量拉取只取其后的新消息

  // 滚动 / 未读
  unreadCount: number

  // 会话元数据
  lastModified: number
}

export function createSessionViewState(sessionId: string): SessionViewState {
  return {
    sessionId,
    messages: [],
    headOffset: 0,
    totalCount: 0,
    hasOlder: false,
    tailAnchorUuid: null,
    unreadCount: 0,
    lastModified: 0,
  }
}

// ── 全局注册表（设计文档 §3.0：per-session 共享，非 per-tab）─────────────────

export const sessionStore = new Map<string, SessionViewState>()

/** 当前激活 tab 展示的 session（与 app.ts 的 selectedId 同步维护） */
export let activeSessionId: string | null = null

export function setActiveSessionId(id: string | null): void {
  activeSessionId = id
}

export function getActiveViewState(): SessionViewState | null {
  return activeSessionId !== null ? getViewState(activeSessionId) : null
}

export function getViewState(sessionId: string): SessionViewState {
  let st = sessionStore.get(sessionId)
  if (st === undefined) {
    st = createSessionViewState(sessionId)
    sessionStore.set(sessionId, st)
  }
  return st
}

// ── 纯状态操作 ──────────────────────────────────────────────────────────────

/** 尾部页（getLastMessages）到达时初始化消息窗口 */
/** Tail page from getLastMessages (totalCount is optional — absent when not provided) */
export interface TailPage {
  messages: ViewMessage[]
  hasMore: boolean
  totalCount?: number
}

export function initFromTailPage(
  st: SessionViewState,
  page: TailPage,
): void {
  st.messages = page.messages.slice()
  st.totalCount = typeof page.totalCount === 'number' ? page.totalCount : page.messages.length
  st.headOffset = Math.max(0, st.totalCount - st.messages.length)
  st.hasOlder = page.hasMore || st.headOffset > 0
  st.tailAnchorUuid = st.messages.length > 0
    ? (st.messages[st.messages.length - 1]?.uuid ?? null)
    : null
}

/**
 * 追加增量新消息（UUID 去重），返回真正新增的部分（供 DOM append）。
 * 同步尾部锚点与 totalCount 下界。
 */
export function appendNewMessages(st: SessionViewState, msgs: ViewMessage[]): ViewMessage[] {
  if (msgs.length === 0) return []
  const known = new Set(st.messages.map((m) => m.uuid))
  const fresh = msgs.filter((m) => !known.has(m.uuid))
  if (fresh.length === 0) return []
  st.messages = [...st.messages, ...fresh]
  st.tailAnchorUuid = fresh[fresh.length - 1]?.uuid ?? st.tailAnchorUuid
  // totalCount 至少要覆盖 headOffset + messages.length
  const implied = st.headOffset + st.messages.length
  if (st.totalCount < implied) st.totalCount = implied
  return fresh
}

/**
 * 整窗替换（备用初始加载 / turn 完成后重拉）。状态层唯一入口：
 * messages/headOffset/tailAnchorUuid/totalCount 下界在此一并维护。
 */
export function setWindow(st: SessionViewState, messages: ViewMessage[], headOffset: number): void {
  st.messages = messages.slice()
  st.headOffset = headOffset
  st.tailAnchorUuid = messages.length > 0 ? (messages[messages.length - 1]?.uuid ?? null) : null
  const implied = headOffset + messages.length
  if (st.totalCount < implied) st.totalCount = implied
  st.hasOlder = headOffset > 0
}

/**
 * 向上翻页：把更早的一页消息 prepend 进窗口。
 * requestedOffset 是该页在 JSONL 中的绝对起始 index。
 * 返回真正新增（未被 UUID 去重掉）的消息（供 DOM prepend，保持原顺序）。
 */
export function prependOlderMessages(
  st: SessionViewState,
  msgs: ViewMessage[],
  requestedOffset: number,
): ViewMessage[] {
  const known = new Set(st.messages.map((m) => m.uuid))
  const fresh = msgs.filter((m) => !known.has(m.uuid))
  if (fresh.length > 0) {
    st.messages = [...fresh, ...st.messages]
    // fresh 占据绝对区间 [requestedOffset, requestedOffset+fresh.length)
    st.headOffset = requestedOffset
    st.hasOlder = st.headOffset > 0
  } else {
    // 整页都是已展示消息（totalCount 轻微误差导致的重叠）：只推进 headOffset，
    // 不越过旧 headOffset，避免跳过未知消息。
    st.headOffset = Math.min(st.headOffset, requestedOffset + Math.max(msgs.length, 0))
    st.hasOlder = st.headOffset > 0
  }
  return fresh
}

/** 计算下一页"加载更早"的绝对 offset（保守多拉，见设计 §10.2） */
export function nextOlderOffset(st: SessionViewState, pageSize: number): number | null {
  if (st.headOffset <= 0) return null
  return Math.max(0, st.headOffset - pageSize)
}
