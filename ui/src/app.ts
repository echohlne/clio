// clio — 会话浏览器 UI
// 通过 @tauri-apps/api/core invoke 与 Rust 后端通信

import {
  relativeTime, escapeHtml, cwdShort, sessionDisplayTitle, classifyMessage,
} from './pure.ts'
import {
  getViewState, setActiveSessionId,
  initFromTailPage, appendNewMessages, prependOlderMessages, nextOlderOffset,
  setWindow,
  type ViewMessage,
} from './session-view.ts'
import {
  appSettings, tagColor, applyFonts, applyTheme, applyFontSize,
  initSettingsPanel, matchHotkey,
} from './settings.ts'
import {
  VIRTUAL_CHUNK, appendMsg, fmtBytes, setViewMode,
  resetLastRenderedDate, getLastRenderedDate, setLastRenderedDate,
  DISPLAY_TZ,
} from './message-render.ts'
import { invoke } from '@tauri-apps/api/core'
import { t, applyI18n } from './i18n.ts'


interface SessionSummaryDto {
  sessionId: string
  cwd: string
  summary: string | null
  firstPrompt: string | null
  customTitle: string | null
  tags: string[]
  gitBranch: string | null
  lastModified: number
  createdAt: number
  archived: boolean
  fileSize: number
  /** 会话是否由人工在终端输入发起（false = SDK/子代理/探针会话） */
  isHumanInitiated: boolean
}

/** MessageDto — renderer 层消息形状（与 session-view.ts 的 ViewMessage 同构，
 *  TypeScript 结构类型兼容，无需显式 cast） */
type MessageDto = ViewMessage

interface MessagePageDto {
  messages: MessageDto[]
  cursor: string | null
  hasMore: boolean
  totalCount?: number
}

// ── 状态 ──────────────────────────────────────────────────────────────────

let selectedId: string | null = null
let ctxTarget: SessionSummaryDto | null = null
/** 仅显示用户发起的会话（隐藏工具/子代理/API 创建的会话）*/
let filterUserOnly = appSettings.filterUserOnly
let searchQuery = ''
/** 视图模式：clean = 用户输入 + 模型回复；full = 含 thinking/工具调用/结果 (persisted in settings) */
// viewMode read via appSettings.viewMode — local var removed (unused)
/** 上次渲染的会话列表（供相对时间自动刷新用）*/
let lastSessions: SessionSummaryDto[] = []

/** 活跃会话状态的快捷访问器（selectedId 非空时才调用） */
function vs() { return getViewState(selectedId!) }

// ── T2.10 标签页状态 ───────────────────────────────────────────────────────
interface Tab { sessionId: string; title: string }
const openTabs: Tab[] = []
let activeTabId: string | null = null

// ── DOM 引用 ───────────────────────────────────────────────────────────────

const sessionList = document.getElementById('session-list') as HTMLUListElement
const sessionCount = document.getElementById('session-count') as HTMLElement
const searchInput = document.getElementById('search-input') as HTMLInputElement
const statusConn = document.getElementById('status-conn') as HTMLElement
const statusCountEl = document.getElementById('status-count') as HTMLElement
const msgArea = document.getElementById('message-area') as HTMLElement
const ctxMenu = document.getElementById('ctx-menu') as HTMLElement
const headerTitle = document.getElementById('session-header-title') as HTMLElement
const headerCwd = document.getElementById('session-header-cwd') as HTMLElement

// T2.10 DOM
const tabBar = document.getElementById('tab-bar') as HTMLElement
const searchBar = document.getElementById('search-bar') as HTMLElement
const searchBarInput = document.getElementById('search-bar-input') as HTMLInputElement
const searchBarCount = document.getElementById('search-bar-count') as HTMLElement
const searchBarPrev = document.getElementById('search-bar-prev') as HTMLButtonElement
const searchBarNext = document.getElementById('search-bar-next') as HTMLButtonElement
const searchBarClose = document.getElementById('search-bar-close') as HTMLButtonElement
const cmdPalette = document.getElementById('cmd-palette') as HTMLElement
const cmdInput = document.getElementById('cmd-input') as HTMLInputElement
const cmdResults = document.getElementById('cmd-results') as HTMLElement

// T3.2 全局搜索 → 已合并至侧栏全文搜索（searchFullText）

// ── Toast 通知（轻量无依赖）──────────────────────────────────────────────────
function showToast(msg: string, type: 'info' | 'error' = 'info'): void {
  const el = document.createElement('div')
  el.className = `app-toast app-toast-${type}`
  el.textContent = msg
  document.body.appendChild(el)
  requestAnimationFrame(() => el.classList.add('app-toast-show'))
  setTimeout(() => {
    el.classList.remove('app-toast-show')
    setTimeout(() => el.remove(), 300)
  }, type === 'error' ? 5000 : 3000)
}

// 滚到底部浮动按钮 DOM
const scrollBottomBtn = document.getElementById('scroll-bottom-btn') as HTMLButtonElement

/** 更新滚到底部按钮：滚动距底部 >300px 时显示；有未读时显示计数 */
function updateScrollBottomBtn(): void {
  if (scrollBottomBtn == null) return
  const away = msgArea.scrollHeight - msgArea.scrollTop - msgArea.clientHeight > 300
  scrollBottomBtn.classList.toggle('visible', away)
  const unread = selectedId !== null ? vs().unreadCount : 0
  if (unread > 0) {
    scrollBottomBtn.textContent = `↓ ${String(unread)}`
    scrollBottomBtn.classList.add('has-unread')
    scrollBottomBtn.title = `${String(unread)} 条新消息，点击回到底部`
  } else {
    scrollBottomBtn.textContent = '↓'
    scrollBottomBtn.classList.remove('has-unread')
    scrollBottomBtn.title = t('scroll_to_bottom')
  }
}

if (scrollBottomBtn != null) {
  scrollBottomBtn.addEventListener('click', () => {
    msgArea.scrollTo({ top: msgArea.scrollHeight, behavior: 'smooth' })
    if (selectedId !== null) vs().unreadCount = 0
    updateScrollBottomBtn()
  })
  // 滚动时更新可见性 + 到底时清零未读
  msgArea.addEventListener('scroll', () => {
    const atBottom = msgArea.scrollHeight - msgArea.scrollTop - msgArea.clientHeight < 60
    if (atBottom && selectedId !== null) vs().unreadCount = 0
    updateScrollBottomBtn()
  })
}

function sessionTitle(s: SessionSummaryDto): string {
  return sessionDisplayTitle(s)
}

/** meta 行统一重绘（从 dataset 读各段，多个异步回调都调这个，不互相覆盖） */
function renderMetaEl(el: HTMLElement): void {
  const parts: string[] = []
  if (el.dataset['start']) parts.push(el.dataset['start'])
  if (el.dataset['mod'])   parts.push(el.dataset['mod'])
  if (el.dataset['size'])  parts.push(el.dataset['size'])
  if (el.dataset['count']) parts.push(el.dataset['count'])
  if (el.dataset['token']) parts.push(el.dataset['token'])
  el.textContent = parts.join(' · ')
}

// ── 会话列表渲染 ───────────────────────────────────────────────────────────

function renderSessions(list: SessionSummaryDto[], snippetMap?: Map<string, string>): void {
  sessionList.innerHTML = ''
  if (list.length === 0) {
    sessionList.innerHTML = `<li class="session-empty">${t('no_sessions')}</li>`
    return
  }
  for (const s of list) {
    const li = document.createElement('li')
    const isActive = (Date.now() - s.lastModified) < 60_000
    li.className = 'session-item' + (s.archived ? ' archived' : '') + (s.sessionId === selectedId ? ' selected' : '') + (isActive ? ' active' : '')
    li.dataset['sid'] = s.sessionId
    const cwd = cwdShort(s.cwd)
    const startDate = new Date(s.createdAt)
    const startStr = new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit',
      hour12: false, timeZone: DISPLAY_TZ,
    }).format(startDate).replace(/\//g, '-')
    const originBadge = !s.isHumanInitiated
      ? '<span class="session-origin-badge" title="非用户直接发起（工具/子代理/API）">API</span>'
      : ''
    const activeDot = isActive
      ? '<span class="session-active-dot" title="活跃中（60s内有修改）"></span>'
      : ''
    const snippet = snippetMap?.get(s.sessionId)
    const snippetHtml = snippet !== undefined
      ? `<div class="session-snippet">${escapeHtml(snippet.slice(0, 120))}</div>`
      : ''
    li.innerHTML = `
      <div class="session-title-row">
        ${activeDot}<span class="session-title">${escapeHtml(sessionTitle(s))}</span>
        <span class="session-time session-modified">${relativeTime(s.lastModified)}</span>
      </div>
      <div class="session-cwd" title="${escapeHtml(s.cwd)}">${escapeHtml(cwd)}</div>
      ${snippetHtml}
      <div class="session-meta">
        <span class="session-time">${startStr}</span>
        ${originBadge}
        ${s.tags.map((t) => `<span class="session-tag" style="${tagColor(t)}">${escapeHtml(t)}</span>`).join('')}
      </div>
    `
    li.addEventListener('click', () => { void selectSession(s) })
    li.addEventListener('contextmenu', (e) => { e.preventDefault(); showCtxMenu(e, s) })
    sessionList.appendChild(li)
  }
}

// ── 加载会话列表 ──────────────────────────────────────────────────────────

async function loadSessions(): Promise<void> {
  try {
    const opts: { includeArchived?: boolean; search?: string } = {}
    if (appSettings.filterArchived) opts.includeArchived = true
    if (searchQuery.trim()) opts.search = searchQuery.trim()

    const { sessions: rawList, total: rawTotal } = await invoke<{ sessions: SessionSummaryDto[]; total: number }>('list_sessions', opts)
    const list = filterUserOnly ? rawList.filter((s) => s.isHumanInitiated) : rawList
    const total = filterUserOnly ? list.length : rawTotal

    renderSessions(list)
    lastSessions = list
    sessionCount.textContent = String(total)
    statusCountEl.textContent = `共 ${String(total)} 条`
    statusConn.textContent = t('connected')
    statusConn.className = ''

    // 无条件尝试拉新消息：lastModified 信号不可靠（SDK 读文件时间戳滞后），
    // reloadCurrentSession 本身很轻（一次 IPC，无新消息立即返回空页），每3秒直接查最稳。
    if (selectedId !== null) {
      const updated = list.find((s) => s.sessionId === selectedId)
      if (updated !== undefined) {
        // 用户未向上滚动时才自动重载（避免打断历史浏览）
        const atBottom = msgArea.scrollHeight - msgArea.scrollTop - msgArea.clientHeight < 120
        if (atBottom) {
          void reloadCurrentSession(updated)
        }
      }
    }
  } catch {
    sessionCount.textContent = '—'
    sessionList.innerHTML = `<li class="session-empty">${t('loading_failed')}</li>`
    statusConn.textContent = t('disconnected')
    statusConn.className = 'disconnected'
  }
}

// 相对时间自动刷新（30s）：仅重渲染缓存的列表数据，不重新拉取。
// 右键菜单打开或搜索框聚焦时跳过，避免打断交互。
setInterval(() => {
  if (ctxMenu.style.display === 'block') return
  if (document.activeElement === searchInput) return
  if (lastSessions.length > 0) renderSessions(lastSessions)
}, 30_000)

/** 在不清空消息区的情况下追加新消息（用于自动刷新） */
async function reloadCurrentSession(_s: SessionSummaryDto): Promise<void> {
  if (selectedId === null) return
  const st = vs()
  try {
    let newMsgs: MessageDto[]

    if (st.tailAnchorUuid !== null) {
      // 尾部加载模式：用 getLastMessages(60) + UUID 锚点，只取锚点后的新消息
      const tail = await invoke<MessagePageDto>('get_last_messages', { sessionId: selectedId, count: 60 })
      const idx = tail.messages.findIndex((m) => m.uuid === st.tailAnchorUuid)
      if (idx === -1) {
        // 锚点不在窗口里（新消息很多）→ 全部视为新消息，用 UUID 去重
        const knownUuids = new Set(st.messages.map((m) => m.uuid))
        newMsgs = tail.messages.filter((m) => !knownUuids.has(m.uuid))
      } else {
        newMsgs = tail.messages.slice(idx + 1)
      }
    } else {
      // 正常 offset 分页模式
      const nextOffset = st.headOffset + st.messages.length
      const nextCursor = nextOffset > 0 ? btoa(JSON.stringify({ offset: nextOffset })) : null
      const page = await invoke<MessagePageDto>('get_messages', { sessionId: selectedId, cursor: nextCursor, pageSize: 50 })
      const knownUuids = new Set(st.messages.map((m) => m.uuid))
      newMsgs = page.messages.filter((m) => !knownUuids.has(m.uuid))
    }

    const fresh = appendNewMessages(st, newMsgs)
    if (fresh.length === 0) return

    // 新用户消息到达时，按内容匹配移除对应的乐观渲染占位。
    for (const realMsg of fresh.filter((m) => m.type === 'user')) {
      const realContent = typeof realMsg.content === 'string' ? realMsg.content.trim() : ''
      if (realContent === '' || realContent.includes('⟪')) continue
      const optimistics = Array.from(msgArea.querySelectorAll<HTMLElement>('[data-local-optimistic="1"]'))
      const match = optimistics.find((el) => (el.dataset['localContent'] ?? '').trim() === realContent)
      if (match !== undefined) match.remove()
    }

    const frag = document.createDocumentFragment()
    for (const m of fresh) appendMsg(frag, m)
    msgArea.appendChild(frag)
    const atBottom2 = msgArea.scrollHeight - msgArea.scrollTop - msgArea.clientHeight < 120
    if (atBottom2) {
      requestAnimationFrame(() => { msgArea.scrollTop = msgArea.scrollHeight })
    } else {
      st.unreadCount += fresh.length
      updateScrollBottomBtn()
    }
  } catch { /* 静默失败 */ }
}

// ── 选中会话并加载消息 ────────────────────────────────────────────────────

let selectSession = async (s: SessionSummaryDto): Promise<void> => {
  selectedId = s.sessionId
  setActiveSessionId(s.sessionId)
  const st = vs()
  st.lastModified = s.lastModified
  ctxTarget = s

  // 更新右侧标题
  const title = sessionTitle(s)
  headerTitle.textContent = title
  headerTitle.title = title
  headerCwd.textContent = s.cwd
  headerCwd.title = s.cwd

  // 更新 info bar：开始时间 + 最后修改 + 标签
  const infoBar = document.getElementById('session-info-bar')
  if (infoBar !== null) {
    const startFmt = new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit',
      hour12: false, timeZone: DISPLAY_TZ,
    }).format(new Date(s.createdAt)).replace(/\//g, '-')
    const tagHtml = s.tags.length > 0
      ? s.tags.map((t) =>
          `<span class="session-info-tag" data-sid="${escapeHtml(s.sessionId)}" title="点击编辑标签">${escapeHtml(t)}</span>`
        ).join('')
      : `<span class="session-info-tag session-info-tag-empty" data-sid="${escapeHtml(s.sessionId)}" title="点击设置标签">+ 标签</span>`
    infoBar.innerHTML = `
      <span class="session-info-item"><span class="session-info-label">开始</span><span class="session-info-value">${startFmt}</span></span>
      <span class="session-info-item"><span class="session-info-label">修改</span><span class="session-info-value">${relativeTime(s.lastModified)}</span></span>
      <span class="session-info-item">${tagHtml}</span>
    `
    // 标签 pill 点击 → 触发标签编辑
    for (const pill of Array.from(infoBar.querySelectorAll<HTMLElement>('.session-info-tag'))) {
      pill.addEventListener('click', () => {
        ctxTarget = s
        const current = s.tags.join(', ')
        void showInputDialog(t('tag_dialog_label'), current).then((tag) => {
          if (tag !== null) {
            const value = tag.trim() !== '' ? tag.trim() : null
            void invoke('tag_session', { sessionId: s.sessionId, tag: value }).then(() => { void loadSessions() })
          }
        })
      })
    }
  }
  headerCwd.title = s.cwd
  // 更新会话元信息行（统一用 dataset 存各段，避免多个异步回调相互覆盖）
  const metaEl = document.getElementById('session-header-meta')
  if (metaEl !== null) {
    const startStr = new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit',
      hour12: false, timeZone: DISPLAY_TZ,
    }).format(new Date(s.createdAt)).replace(/\//g, '-')
    const modStr = relativeTime(s.lastModified)
    metaEl.dataset['start'] = `开始 ${startStr}`
    metaEl.dataset['mod']   = `最后活动 ${modStr}`
    metaEl.dataset['size']  = fmtBytes(s.fileSize)
    metaEl.dataset['count'] = ''
    metaEl.dataset['token'] = ''
    renderMetaEl(metaEl)
    // 异步加载 token 用量（JSONL 扫描可能较慢，不阻塞 UI）
    const capturedSid = s.sessionId
    void invoke<{ inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number }>('get_usage', { sessionId: s.sessionId }).then((u) => {
      if (capturedSid !== selectedId) return
      const fmt = (n: number): string => n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
      const totalIn = u.inputTokens + u.cacheReadTokens + u.cacheCreationTokens
      const hitRate = totalIn > 0 ? Math.round(u.cacheReadTokens / totalIn * 100) : 0
      metaEl.dataset['token'] = `↑${fmt(u.inputTokens)} ↓${fmt(u.outputTokens)}` +
        (hitRate > 0 ? ` 缓存${hitRate}%` : '')
      renderMetaEl(metaEl)
    }).catch(() => { /* ignore */ })
  }

  // 高亮列表项
  for (const li of Array.from(sessionList.querySelectorAll<HTMLElement>('.session-item'))) {
    li.classList.toggle('selected', li.dataset['sid'] === s.sessionId)
  }

  // 清空消息区
  msgArea.innerHTML = `<div class="msg-loading">${t('loading_messages')}</div>`

  // 单次调用从 JSONL 末尾反向读取最新消息（O(N)，无多次往返）
  const rawPage = await invoke<MessagePageDto>('get_last_messages', { sessionId: s.sessionId, count: 200 })
    .catch((): MessagePageDto => ({ messages: [], cursor: null, hasMore: false }))
  const page: MessagePageDto = rawPage

  // 会话可能已被切换：丢弃过期结果
  if (s.sessionId !== selectedId) return
  initFromTailPage(st, page)

  // 更新 meta 行的总消息数（由 get_last_messages 的 totalCount 触发）
  if (metaEl !== null && page.totalCount !== undefined) {
    metaEl.dataset['count'] = `${String(page.totalCount)} 条`
    renderMetaEl(metaEl)
  }

  const currentMessages = st.messages

  // 一次性渲染 + 滚到底部
  resetLastRenderedDate()
  st.unreadCount = 0
  msgArea.innerHTML = ''
  if (currentMessages.length === 0) {
    msgArea.innerHTML = `<div class="empty-state"><div class="hint">${t('no_messages')}</div><div class="empty-state-sub">${t('empty_sub')}</div></div>`
    return
  }
  for (let i = 0; i < currentMessages.length; i += VIRTUAL_CHUNK) {
    const chunk = currentMessages.slice(i, i + VIRTUAL_CHUNK)
    const frag = document.createDocumentFragment()
    for (const m of chunk) appendMsg(frag, m)
    msgArea.appendChild(frag)
    if (i + VIRTUAL_CHUNK < currentMessages.length) {
      await new Promise((r) => requestAnimationFrame(() => { r(null) }))
    }
  }
  requestAnimationFrame(() => {
    msgArea.scrollTop = msgArea.scrollHeight
    updateScrollBottomBtn()
  })
}


/** 从 fileSize 估算初始加载 offset — 已废弃：selectSession 现用 getLastMessages 尾部分页。
 */
// (removed: estimateLastPageCursor — superseded by get_last_messages tail paging)

/** 从 cursor 解码 offset（供计算"加载更早"用） */
function decodeCursorOffset(cursor: string | null): number {
  if (cursor === null) return 0
  try {
    const obj = JSON.parse(atob(cursor)) as { offset?: number }
    return typeof obj.offset === 'number' ? obj.offset : 0
  } catch { return 0 }
}

/** 当前加载的第一条消息的 offset（用于"加载更早"）— 现由 SessionViewState.headOffset 管理 */
// (removed: currentPageOffset, tailLastUuid — now in session-view.ts)

async function loadMessages(sessionId: string, cursor: string | null, append: boolean): Promise<void> {
  try {
    const page = await invoke<MessagePageDto>('get_messages', { sessionId, cursor, pageSize: 50 })
    const st = getViewState(sessionId)

    if (!append) {
      // 非 append 路径（selectSession 已改用 getLastMessages，此路径目前仅作备用）
      setWindow(st, page.messages, decodeCursorOffset(cursor))
      msgArea.innerHTML = ''
      if (page.messages.length === 0) {
        msgArea.innerHTML = `<div class="empty-state"><div class="hint">${t('no_messages')}</div><div class="empty-state-sub">${t('empty_sub')}</div></div>`
      }
    } else {
      // "加载更早"：prepend 到顶部（在当前最早消息之前插入，日期分隔从最旧日期重算）
      const prevScrollHeight = msgArea.scrollHeight
      const requestedOffset = decodeCursorOffset(cursor)
      const fresh = prependOlderMessages(st, page.messages, requestedOffset)
      // 先渲染新消息到临时 fragment，再 prepend
      const savedDate = getLastRenderedDate()
      resetLastRenderedDate()   // 重置，让旧消息的日期从头算
      const frag = document.createDocumentFragment()
      for (const m of fresh) appendMsg(frag, m)
      setLastRenderedDate(savedDate)   // 还原，避免影响后续追加
      msgArea.insertBefore(frag, msgArea.firstChild)
      // 维持滚动位置（新内容插在顶部，底部内容不动）
      requestAnimationFrame(() => {
        msgArea.scrollTop = msgArea.scrollHeight - prevScrollHeight
      })
      return
    }

    // 分批 append（初始加载备用路径）
    for (let i = 0; i < page.messages.length; i += VIRTUAL_CHUNK) {
      const chunk = page.messages.slice(i, i + VIRTUAL_CHUNK)
      const frag = document.createDocumentFragment()
      for (const m of chunk) appendMsg(frag, m)
      msgArea.appendChild(frag)
      if (i + VIRTUAL_CHUNK < page.messages.length) {
        await new Promise((r) => requestAnimationFrame(() => { r(null) }))
      }
    }

    // 初始加载后滚到底部（延迟一帧确保 DOM 高度已计算）
    requestAnimationFrame(() => {
      msgArea.scrollTop = msgArea.scrollHeight
    })
  } catch {
    if (!append) {
      msgArea.innerHTML = `<div class="msg-error">${t('loading_failed')}</div>`
    }
  }
}

/** 用当前 viewMode 重新渲染已缓存的消息（切换视图时调用，不重新拉取） */
function reRenderMessages(): void {
  resetLastRenderedDate()
  msgArea.innerHTML = ''
  const msgs = selectedId !== null ? vs().messages : []
  if (msgs.length === 0) return
  const frag = document.createDocumentFragment()
  for (const m of msgs) appendMsg(frag, m)
  msgArea.appendChild(frag)
  msgArea.scrollTop = msgArea.scrollHeight
}

// ── 右键菜单 ──────────────────────────────────────────────────────────────

function showCtxMenu(e: MouseEvent, s: SessionSummaryDto): void {
  ctxTarget = s
  // 归档菜单项按当前状态动态更新
  const archiveItem = document.getElementById('ctx-archive')
  if (archiveItem !== null) {
    archiveItem.textContent = s.archived ? t('ctx_unarchive') : t('ctx_archive')
  }
  ctxMenu.style.display = 'block'
  ctxMenu.style.left = `${String(e.clientX)}px`
  ctxMenu.style.top = `${String(e.clientY)}px`
}

function hideCtxMenu(): void {
  ctxMenu.style.display = 'none'
}

document.addEventListener('click', hideCtxMenu)
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideCtxMenu() })

document.getElementById('ctx-open-cwd')?.addEventListener('click', () => {
  if (ctxTarget) void invoke('open_path', { dirPath: ctxTarget.cwd })
  hideCtxMenu()
})

document.getElementById('ctx-copy-id')?.addEventListener('click', () => {
  if (ctxTarget) void navigator.clipboard.writeText(ctxTarget.sessionId)
  hideCtxMenu()
})

document.getElementById('ctx-copy-resume')?.addEventListener('click', () => {
  if (ctxTarget) {
    void invoke<string>('resume_command', { sessionId: ctxTarget.sessionId }).then((cmd) => {
      void navigator.clipboard.writeText(cmd)
    })
  }
  hideCtxMenu()
})

document.getElementById('ctx-open-terminal')?.addEventListener('click', () => {
  if (ctxTarget) void invoke('open_in_terminal', { sessionId: ctxTarget.sessionId, cwd: ctxTarget.cwd })
  hideCtxMenu()
})

document.getElementById('ctx-fork')?.addEventListener('click', () => {
  if (ctxTarget) {
    void invoke('fork_session', { sessionId: ctxTarget.sessionId }).then(() => {
      void loadSessions()
    })
  }
  hideCtxMenu()
})

// ── 自定义输入弹窗（替代 sandbox 模式下不可用的原生 prompt）──────────────

function showInputDialog(label: string, defaultValue: string): Promise<string | null> {
  return new Promise((resolve) => {
    const overlay = document.getElementById('input-modal')!
    const labelEl = document.getElementById('input-modal-label')!
    const input = document.getElementById('input-modal-input') as HTMLInputElement
    const okBtn = document.getElementById('input-modal-ok')!
    const cancelBtn = document.getElementById('input-modal-cancel')!

    labelEl.textContent = label
    input.value = defaultValue
    overlay.classList.add('visible')
    setTimeout(() => { input.focus(); input.select() }, 30)

    function finish(value: string | null) {
      overlay.classList.remove('visible')
      okBtn.removeEventListener('click', onOk)
      cancelBtn.removeEventListener('click', onCancel)
      input.removeEventListener('keydown', onKeydown)
      overlay.removeEventListener('mousedown', onBackdrop)
      resolve(value)
    }
    function onOk() { finish(input.value) }
    function onCancel() { finish(null) }
    function onKeydown(e: KeyboardEvent) {
      if (e.key === 'Enter') { e.preventDefault(); finish(input.value) }
      if (e.key === 'Escape') { e.preventDefault(); finish(null) }
    }
    function onBackdrop(e: MouseEvent) {
      if (e.target === overlay) finish(null)
    }
    okBtn.addEventListener('click', onOk)
    cancelBtn.addEventListener('click', onCancel)
    input.addEventListener('keydown', onKeydown)
    overlay.addEventListener('mousedown', onBackdrop)
  })
}

// ── T3.3: 重命名 / 标签 / 归档 ────────────────────────────────────────────

document.getElementById('ctx-rename')?.addEventListener('click', () => {
  const target = ctxTarget
  hideCtxMenu()
  if (!target) return
  const current = target.customTitle ?? sessionTitle(target)
  void showInputDialog(t('rename_dialog'), current).then((title) => {
    if (title !== null && title.trim() !== '') {
      void invoke('rename_session', { sessionId: target.sessionId, title: title.trim() }).then(() => {
        void loadSessions()
      })
    }
  })
})

document.getElementById('ctx-tag')?.addEventListener('click', () => {
  const target = ctxTarget
  hideCtxMenu()
  if (!target) return
  showTagDialog(target.tags, (newTags) => {
    const value = newTags.length > 0 ? newTags.join(',') : null
    void invoke('tag_session', { sessionId: target.sessionId, tag: value }).then(() => {
      void loadSessions()
    })
  })
})

// ── 标签编辑弹窗（pill 删除 + 输入框添加）────────────────────────────────

function showTagDialog(initialTags: string[], onSave: (tags: string[]) => void): void {
  const overlay = document.getElementById('tag-modal')!
  const pillsEl = document.getElementById('tag-pills')!
  const tagInput = document.getElementById('tag-input') as HTMLInputElement
  const addBtn = document.getElementById('tag-add-btn')!
  const okBtn = document.getElementById('tag-modal-ok')!
  const cancelBtn = document.getElementById('tag-modal-cancel')!

  let tags = [...initialTags]

  function renderPills(): void {
    pillsEl.innerHTML = ''
    if (tags.length === 0) {
      const hint = document.createElement('span')
      hint.className = 'tag-empty-hint'
      hint.textContent = t('tag_empty_hint')
      pillsEl.appendChild(hint)
      return
    }
    for (const t of tags) {
      const pill = document.createElement('span')
      pill.className = 'tag-pill'
      pill.textContent = t
      const rm = document.createElement('button')
      rm.className = 'tag-pill-remove'
      rm.type = 'button'
      rm.textContent = '×'
      rm.title = `删除 ${t}`
      rm.addEventListener('click', () => {
        tags = tags.filter((x) => x !== t)
        renderPills()
      })
      pill.appendChild(rm)
      pillsEl.appendChild(pill)
    }
  }

  function addTag(): void {
    const v = tagInput.value.trim()
    if (v === '' || tags.includes(v)) { tagInput.value = ''; return }
    tags = [...tags, v]
    tagInput.value = ''
    renderPills()
    tagInput.focus()
  }

  function finish(save: boolean): void {
    overlay.classList.remove('visible')
    addBtn.removeEventListener('click', addTag)
    okBtn.removeEventListener('click', onOk)
    cancelBtn.removeEventListener('click', onCancel)
    tagInput.removeEventListener('keydown', onKeydown)
    overlay.removeEventListener('mousedown', onBackdrop)
    if (save) onSave(tags)
  }
  function onOk() { finish(true) }
  function onCancel() { finish(false) }
  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter') { e.preventDefault(); addTag() }
    if (e.key === 'Escape') { e.preventDefault(); finish(false) }
  }
  function onBackdrop(e: MouseEvent) { if (e.target === overlay) finish(false) }

  renderPills()
  tagInput.value = ''
  overlay.classList.add('visible')
  setTimeout(() => tagInput.focus(), 30)

  addBtn.addEventListener('click', addTag)
  okBtn.addEventListener('click', onOk)
  cancelBtn.addEventListener('click', onCancel)
  tagInput.addEventListener('keydown', onKeydown)
  overlay.addEventListener('mousedown', onBackdrop)
}

document.getElementById('ctx-archive')?.addEventListener('click', () => {
  if (ctxTarget) {
    const shouldArchive = !ctxTarget.archived
    void invoke('archive_session', { sessionId: ctxTarget.sessionId, archived: shouldArchive }).then(() => {
      void loadSessions()
    })
  }
  hideCtxMenu()
})

// ── 导出为 HTML ────────────────────────────────────────────────────────────

function buildExportHtml(s: SessionSummaryDto, messages: { type: string; content: string; timestamp: number }[]): string {
  const title = sessionTitle(s)
  const rows = messages.map((m) => {
    const role = m.type === 'user' ? t('msg_role_user') : m.type === 'assistant' ? t('msg_role_assistant') : t('msg_role_system')
    const ts = m.timestamp > 0
      ? new Intl.DateTimeFormat('zh-CN', {
          year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', second: '2-digit',
          hour12: false,
        }).format(new Date(m.timestamp)).replace(/\//g, '-')
      : ''
    const escaped = escapeHtml(m.content)
    return `<div class="msg ${m.type}"><div class="hdr"><span class="role">${role}</span><span class="ts">${ts}</span></div><pre class="body">${escaped}</pre></div>`
  }).join('\n')
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>${escapeHtml(title)}</title>
<style>
body{font-family:"Segoe UI",sans-serif;background:#1a1a24;color:#e2e2f0;margin:0;padding:24px;line-height:1.65}
h1{font-size:1.1rem;font-weight:600;color:#9296a6;margin-bottom:16px}
.meta{font-size:.82rem;color:#7d8194;margin-bottom:24px}
.msg{max-width:860px;margin:0 auto 16px;padding:10px 14px;border-radius:8px;border:1px solid #2e2e3c}
.msg.user{background:rgba(99,102,241,.08);border-left:2px solid rgba(99,102,241,.5)}
.msg.assistant{background:#21212e;border-left:2px solid rgba(68,147,248,.4)}
.msg.system{background:transparent;color:#7d8194;font-size:.85rem;text-align:center;border:none}
.hdr{display:flex;gap:8px;align-items:baseline;margin-bottom:6px}
.role{font-size:.8rem;font-weight:700;color:#6366f1}
.msg.user .role{color:#4493f8}
.ts{font-size:.75rem;color:#9296a6;opacity:.7}
pre.body{margin:0;white-space:pre-wrap;word-break:break-word;font-family:inherit;font-size:.95rem}
</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
<div class="meta">${escapeHtml(s.cwd)} · 导出于 ${new Date().toLocaleString('zh-CN')}</div>
${rows}
</body>
</html>`
}

document.getElementById('ctx-export-html')?.addEventListener('click', async () => {
  const target = ctxTarget
  hideCtxMenu()
  if (target === null) return
  try {
    const page = await invoke<{ messages: Array<{ type: string; content: string; timestamp: number }>; totalCount?: number }>(
      'get_last_messages', { sessionId: target.sessionId, count: 999999 }
    )
    const html = buildExportHtml(target, page.messages)
    const result = await invoke<{ ok: boolean; path: string }>(
      'export_session_html', { sessionId: target.sessionId, html }
    )
    if (result.ok) showToast(t('exported_to', { path: result.path }))
  } catch (e) {
    showToast(t('export_html_failed'), 'error')
    console.error(e)
  }
})

// ── 导出为 JSONL ───────────────────────────────────────────────────────────

document.getElementById('ctx-export-jsonl')?.addEventListener('click', async () => {
  const target = ctxTarget
  hideCtxMenu()
  if (target === null) return
  try {
    const result = await invoke<{ ok: boolean; path: string }>(
      'export_session_jsonl', { sessionId: target.sessionId }
    )
    if (result.ok) showToast(t('exported_to', { path: result.path }))
  } catch (e) {
    showToast(t('export_jsonl_failed'), 'error')
    console.error(e)
  }
})

// ── 含归档开关（已迁移至设置面板「会话 · 显示归档」，配置持久化）────────────

// ── 搜索 + 一键清除 ───────────────────────────────────────────────────────

const searchClearBtn = document.getElementById('search-clear') as HTMLButtonElement | null

let searchTimer: ReturnType<typeof setTimeout> | null = null
searchInput.addEventListener('input', () => {
  if (searchClearBtn !== null) searchClearBtn.style.display = searchInput.value ? 'block' : 'none'
  if (searchTimer !== null) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    searchQuery = searchInput.value
    if (searchQuery.trim() !== '') {
      void searchFullText(searchQuery)
    } else {
      void loadSessions()
    }
  }, 300)
})

searchClearBtn?.addEventListener('click', () => {
  searchInput.value = ''
  if (searchClearBtn !== null) searchClearBtn.style.display = 'none'
  searchQuery = ''
  void loadSessions()
})

// ── 加载更早（历史消息，滚动到顶部自动触发）────────────────────────────────

let loadingOlder = false   // 防止并发重复触发

msgArea.addEventListener('scroll', () => {
  // 滚动到顶部 50px 以内时自动加载更早消息
  if (msgArea.scrollTop > 50) return
  if (loadingOlder || selectedId === null) return
  const st = vs()
  const olderOffset = nextOlderOffset(st, 50)
  if (olderOffset === null) return
  loadingOlder = true
  const olderCursor = btoa(JSON.stringify({ offset: olderOffset }))
  void loadMessages(selectedId, olderCursor, true).finally(() => { loadingOlder = false })
})

// ── 视图模式切换（已迁移至设置面板；reRenderMessages 直接读取 appSettings.viewMode）──

// ── 视图切换：消息 / 调用树 ────────────────────────────────────────────────

const viewModeBar = document.getElementById('view-mode-bar') as HTMLElement | null
const viewTabMessages = document.getElementById('view-tab-messages') as HTMLButtonElement | null
const viewTabCalltree = document.getElementById('view-tab-calltree') as HTMLButtonElement | null
const calltreeArea = document.getElementById('calltree-area') as HTMLElement | null
// current right pane tracked implicitly via DOM classes

/** usage 缓存：避免每次切调用树/选会话都触发 Rust 全文件扫描 */
const usageCache = new Map<string, { lastModified: number; usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number } }>()

function fetchUsage(sid: string, lastModified: number): Promise<{ inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number } | null> {
  const hit = usageCache.get(sid)
  if (hit !== undefined && hit.lastModified === lastModified) return Promise.resolve(hit.usage)
  return invoke<{ inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number }>(
    'get_usage', { sessionId: sid }
  ).then((u) => {
    usageCache.set(sid, { lastModified, usage: u })
    return u
  }).catch(() => null)
}

/** 渲染调用树：概览统计 + Token 分布 + 轮次卡片（含工具节点） */
function renderCallTree(): void {
  if (calltreeArea === null) return
  calltreeArea.innerHTML = ''
  if (selectedId === null) {
    calltreeArea.innerHTML = `<div class="msg-loading">${t('calltree_no_session')}</div>`
    return
  }
  const st = vs()
  const msgs = st.messages
  const sid = selectedId

  if (msgs.length === 0) {
    calltreeArea.innerHTML = `<div class="empty-state"><div class="hint">${t('calltree_empty')}</div><div class="empty-state-sub">${t('calltree_empty_sub')}</div></div>`
    return
  }

  // ── 索引 ──
  const resultByToolId = new Map<string, { isError: boolean; summary: string }>()
  for (const m of msgs) {
    if (m.type === 'user' && m.toolResults) {
      for (const r of m.toolResults) resultByToolId.set(r.toolUseId, { isError: r.isError, summary: r.summary })
    }
  }
  const mainMsgs = msgs.filter((m) => !m.sidechain && classifyMessage(m).kind !== 'SysInjected')
  const sidechainMsgs = msgs.filter((m) => m.sidechain === true)
  const sidechainByParentTool = new Map<string, (typeof msgs[0])[]>()
  for (const m of sidechainMsgs) {
    const key = m.parentToolUseId ?? m.parentUuid ?? ''
    if (!sidechainByParentTool.has(key)) sidechainByParentTool.set(key, [])
    sidechainByParentTool.get(key)!.push(m)
  }

  const fmtTokens = (m: typeof msgs[0]): string => {
    const extra = (m as unknown as Record<string, unknown>)['extra'] as Record<string, unknown> | undefined
    const u = extra?.['tokenUsage'] as { inputTokens?: number; outputTokens?: number } | undefined
    if (!u || ((u.inputTokens ?? 0) + (u.outputTokens ?? 0) === 0)) return ''
    const f = (n: number | undefined): string => n && n > 0 ? (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)) : '—'
    return `↑${f(u.inputTokens)} ↓${f(u.outputTokens)}`
  }
  const fmtTs = (ms: number): string => ms > 0 ? new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(new Date(ms)) : ''

  // ── 工具图标映射 ──
  const toolIcon = (name: string, isError: boolean): string => {
    if (isError) return '✕'
    const n = name.toLowerCase()
    if (n.includes('bash') || n.includes('shell') || n.includes('cmd')) return '⌨'
    if (n.includes('read') || n.includes('file') || n.includes('write')) return '📄'
    if (n.includes('search') || n.includes('grep') || n.includes('glob')) return '🔍'
    if (n.includes('web') || n.includes('fetch') || n.includes('http')) return '🌐'
    if (n.includes('agent') || n.includes('sub')) return '🤖'
    if (n.includes('edit') || n.includes('patch')) return '✏'
    if (n.includes('todo') || n.includes('task')) return '☑'
    return '⚙'
  }

  // ── 预计算会话级统计 ──
  const assistantMsgs = mainMsgs.filter((m) => m.type === 'assistant')
  const totalTools = assistantMsgs.reduce((s, m) => s + (m.toolCalls?.length ?? 0), 0)
  const totalErrors = Array.from(resultByToolId.values()).filter((r) => r.isError).length
  const sysMsgs = msgs.filter((m) => classifyMessage(m).kind === 'SysInjected')
  // total duration = last assistant ts - first user ts
  const firstUser = mainMsgs.find((m) => m.type === 'user' && m.timestamp > 0)
  const lastAssistant = [...mainMsgs].reverse().find((m) => m.type === 'assistant' && m.timestamp > 0)
  const totalDurMs = (firstUser && lastAssistant && lastAssistant.timestamp > firstUser.timestamp)
    ? lastAssistant.timestamp - firstUser.timestamp : 0
  const fmtDur = (ms: number): string => {
    if (ms <= 0) return '—'
    const s = ms / 1000
    return s < 60 ? `${s.toFixed(0)}s` : `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, '0')}s`
  }

  // ── 概览卡片 ──
  const overviewTitle = document.createElement('div')
  overviewTitle.className = 'ct-section-title'
  overviewTitle.textContent = t('calltree_overview')
  calltreeArea.appendChild(overviewTitle)

  const overview = document.createElement('div')
  overview.className = 'ct-overview'
  const statRow = document.createElement('div')
  statRow.className = 'ct-stat-row'

  const mkStat = (val: string, label: string, cls?: string): HTMLElement => {
    const el = document.createElement('div')
    el.className = `ct-stat${cls ? ` ${cls}` : ''}`
    const v = document.createElement('div'); v.className = 'ct-stat-val'; v.textContent = val
    const l = document.createElement('div'); l.className = 'ct-stat-label'; l.textContent = label
    el.appendChild(v); el.appendChild(l)
    return el
  }
  statRow.appendChild(mkStat(String(assistantMsgs.length), t('calltree_stat_turns'), 'accent'))
  statRow.appendChild(mkStat(String(totalTools), t('calltree_stat_tools')))
  statRow.appendChild(mkStat(String(totalErrors), t('calltree_stat_errors'), totalErrors > 0 ? 'warn' : ''))
  statRow.appendChild(mkStat(fmtDur(totalDurMs), t('calltree_stat_duration')))
  overview.appendChild(statRow)
  calltreeArea.appendChild(overview)

  // ── Token 用量（分段彩色条）──
  const tokTitle = document.createElement('div')
  tokTitle.className = 'ct-section-title'
  tokTitle.textContent = t('calltree_tokens')
  calltreeArea.appendChild(tokTitle)
  const tokBar = document.createElement('div')
  tokBar.className = 'ct-token-bar'
  tokBar.textContent = t('calltree_loading')
  calltreeArea.appendChild(tokBar)

  void fetchUsage(sid, st.lastModified).then((u) => {
    if (sid !== selectedId) return
    if (u === null) { tokBar.textContent = t('calltree_no_data'); return }
    const total = u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheCreationTokens
    const fmt = (n: number): string => n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
    const pct = (n: number): string => total > 0 ? `${Math.round(n / total * 100)}%` : '0%'
    const pctNum = (n: number): number => total > 0 ? n / total * 100 : 0
    tokBar.innerHTML = ''

    // 分段条
    const segWrap = document.createElement('div'); segWrap.className = 'ct-token-segwrap'
    const segBar = document.createElement('div'); segBar.className = 'ct-token-segbar'
    for (const [cls, n] of [['in', u.inputTokens], ['out', u.outputTokens], ['cr', u.cacheReadTokens], ['cw', u.cacheCreationTokens]] as const) {
      if (n > 0) {
        const seg = document.createElement('div')
        seg.className = `ct-token-seg ${cls}`
        seg.style.width = `${pctNum(n).toFixed(1)}%`
        seg.title = `${fmt(n)} (${pct(n)})`
        segBar.appendChild(seg)
      }
    }
    segWrap.appendChild(segBar)
    tokBar.appendChild(segWrap)

    // 图例
    const legend = document.createElement('div'); legend.className = 'ct-token-legend'
    const labels: [string, string, number][] = [
      ['in', t('calltree_input'), u.inputTokens],
      ['out', t('calltree_output'), u.outputTokens],
      ['cr', t('calltree_cache_read'), u.cacheReadTokens],
      ['cw', t('calltree_cache_write'), u.cacheCreationTokens],
    ]
    for (const [cls, label, n] of labels) {
      const item = document.createElement('span'); item.className = 'ct-token-item'
      item.innerHTML = `<span class="ct-token-dot ${cls}"></span><span class="ct-token-label">${label}</span><span class="ct-token-val">${fmt(n)}</span><span class="ct-token-pct">${pct(n)}</span>`
      legend.appendChild(item)
    }
    const totalItem = document.createElement('span'); totalItem.className = 'ct-token-item'
    totalItem.style.marginLeft = 'auto'
    totalItem.innerHTML = `<span class="ct-token-label">${t('calltree_total')}</span><span class="ct-token-val">${fmt(total)}</span>`
    legend.appendChild(totalItem)
    tokBar.appendChild(legend)
  })

  // ── 系统提示（上下文注入）──
  if (sysMsgs.length > 0) {
    const sysTitle = document.createElement('div')
    sysTitle.className = 'ct-section-title'
    sysTitle.textContent = t('calltree_injection', { n: sysMsgs.length })
    calltreeArea.appendChild(sysTitle)
    for (const m of sysMsgs.slice(0, 8)) {
      const block = document.createElement('div'); block.className = 'ct-sys-block'
      const header = document.createElement('div'); header.className = 'ct-sys-header'
      const preview = m.content.replace(/\s+/g, ' ').slice(0, 90)
      const label = (): string => `${block.classList.contains('open') ? '▼' : '▶'} ${preview}${m.content.length > 90 ? '…' : ''}（${String(m.content.length)} 字符）`
      header.textContent = label()
      const body = document.createElement('pre'); body.className = 'ct-sys-body'
      body.textContent = m.content.slice(0, 3000) + (m.content.length > 3000 ? '\n…（已截断）' : '')
      header.addEventListener('click', () => { block.classList.toggle('open'); header.textContent = label() })
      block.appendChild(header); block.appendChild(body)
      calltreeArea.appendChild(block)
    }
  }

  // ── 轮次树 ──
  const treeTitle = document.createElement('div')
  treeTitle.className = 'ct-section-title'
  treeTitle.textContent = t('calltree_tree')
  calltreeArea.appendChild(treeTitle)

  // 配对 user+assistant 轮次
  const turns: Array<{ user: typeof msgs[0] | null; assistant: typeof msgs[0] | null }> = []
  let pendingUser: typeof msgs[0] | null = null
  for (const m of mainMsgs) {
    const kind = classifyMessage(m).kind
    if (kind === 'ToolResult') continue // 工具结果行跳过（已内联到工具节点）
    if (m.type === 'user') {
      pendingUser = m
    } else if (m.type === 'assistant') {
      turns.push({ user: pendingUser, assistant: m })
      pendingUser = null
    }
  }
  if (pendingUser) turns.push({ user: pendingUser, assistant: null })

  // 渲染工具调用节点（新卡片样式）
  const renderToolNode = (call: { id: string; name: string; summary: string }): HTMLElement => {
    const result = resultByToolId.get(call.id)
    const isErr = result?.isError ?? false
    const node = document.createElement('div')
    node.className = `ct-tool-node${isErr ? ' ct-failed' : ''}`

    const header = document.createElement('div'); header.className = 'ct-tool-header'
    const icon = document.createElement('span')
    icon.className = `ct-tool-icon${isErr ? ' ct-tool-icon-err' : ''}`
    icon.textContent = toolIcon(call.name, isErr)
    const nameEl = document.createElement('span'); nameEl.className = 'ct-tool-name'; nameEl.textContent = call.name
    const summaryEl = document.createElement('span'); summaryEl.className = 'ct-tool-summary'
    summaryEl.textContent = call.summary.replace(call.name, '').trim()
    header.appendChild(icon); header.appendChild(nameEl)
    if (summaryEl.textContent) header.appendChild(summaryEl)

    // 结果行
    if (result?.summary) {
      const arrEl = document.createElement('span'); arrEl.className = 'ct-tool-arr'; arrEl.textContent = '→'
      header.appendChild(arrEl)
      const resWrap = document.createElement('div'); resWrap.className = 'ct-tool-result-wrap'
      const resEl = document.createElement('span'); resEl.className = `ct-tool-result${isErr ? ' ct-tool-result-err' : ''}`
      resEl.textContent = result.summary.slice(0, 120)
      resWrap.appendChild(resEl)
      node.appendChild(header); node.appendChild(resWrap)
    } else {
      node.appendChild(header)
    }

    // 子代理线程
    const subchain = sidechainByParentTool.get(call.id) ?? []
    if (subchain.length > 0) {
      const subBody = document.createElement('div'); subBody.className = 'ct-sub-chain'
      for (const sm of subchain) {
        const row = document.createElement('div'); row.className = 'ct-sub-row'
        const roleEl = document.createElement('span')
        roleEl.className = `ct-sub-role ${sm.type}`
        roleEl.textContent = sm.type === 'assistant' ? t('calltree_subagent') : t('calltree_subagent_result')
        const previewEl = document.createElement('span'); previewEl.className = 'ct-sub-preview'
        previewEl.textContent = sm.content.replace(/⟪[^⟫]*⟫[\s\S]*?⟪\/[^⟫]*⟫/g, '').replace(/\s+/g, ' ').trim().slice(0, 100)
        row.appendChild(roleEl); row.appendChild(previewEl)
        subBody.appendChild(row)
      }
      const colBtn = document.createElement('button'); colBtn.className = 'ct-collapse-btn'; colBtn.textContent = '▼'
      colBtn.addEventListener('click', () => {
        const c = subBody.classList.toggle('ct-collapsed'); colBtn.textContent = c ? '▶' : '▼'
      })
      node.appendChild(colBtn); node.appendChild(subBody)
    }
    return node
  }

  // 渲染每个轮次
  turns.forEach(({ user, assistant }, idx) => {
    const turnEl = document.createElement('div'); turnEl.className = 'ct-turn'
    const turnN = idx + 1

    // 用户行（剥掉工具块编码后若无文字则不渲染，避免空 — 行）
    if (user) {
      const userText = user.content.replace(/⟪[^⟫]*⟫[\s\S]*?⟪\/[^⟫]*⟫/g, '').replace(/\s+/g, ' ').trim()
      if (userText) {
        const userRow = document.createElement('div'); userRow.className = 'ct-user-row'
        const dot = document.createElement('div'); dot.className = 'ct-user-dot'
        const textEl = document.createElement('span'); textEl.className = 'ct-user-text'
        textEl.textContent = userText.slice(0, 120)
        const tsEl = document.createElement('span'); tsEl.className = 'ct-user-ts'; tsEl.textContent = fmtTs(user.timestamp)
        userRow.appendChild(dot); userRow.appendChild(textEl); userRow.appendChild(tsEl)
        turnEl.appendChild(userRow)
      }
    }

    // 助手卡片
    if (assistant) {
      const hasErrors = (assistant.toolCalls ?? []).some((c) => resultByToolId.get(c.id)?.isError)
      const card = document.createElement('div'); card.className = `ct-assistant-card${hasErrors ? ' ct-failed' : ''}`

      // 计算耗时
      let durText = ''
      if (assistant.timestamp > 0 && user && user.timestamp > 0) {
        const diffMs = assistant.timestamp - user.timestamp
        if (diffMs > 0) {
          const s = diffMs / 1000
          durText = s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, '0')}s`
        }
      }
      const tokText = fmtTokens(assistant)
      const toolCount = assistant.toolCalls?.length ?? 0

      const header = document.createElement('div'); header.className = 'ct-assistant-header'
      const dot = document.createElement('div'); dot.className = 'ct-assistant-dot'
      const label = document.createElement('span'); label.className = 'ct-assistant-label'; label.textContent = t('calltree_assistant')
      const turnNum = document.createElement('span'); turnNum.className = 'ct-turn-num'; turnNum.textContent = `#${String(turnN)}`
      header.appendChild(dot); header.appendChild(label); header.appendChild(turnNum)
      if (toolCount > 0) {
        const tc = document.createElement('span'); tc.className = 'ct-turn-num'
        tc.textContent = t('calltree_tools_used', { n: toolCount })
        header.appendChild(tc)
      }
      const tsEl = document.createElement('span'); tsEl.className = 'ct-assistant-ts'; tsEl.textContent = fmtTs(assistant.timestamp)
      header.appendChild(tsEl)
      if (durText) {
        const dur = document.createElement('span'); dur.className = 'ct-msg-duration'; dur.textContent = durText
        dur.title = `用时 ${durText}`; header.appendChild(dur)
      }
      if (tokText) {
        const tok = document.createElement('span'); tok.className = 'ct-msg-tokens'; tok.textContent = tokText
        header.appendChild(tok)
      }
      const badge = document.createElement('span')
      badge.className = `ct-status-badge ${hasErrors ? 'ct-status-err' : 'ct-status-ok'}`
      badge.textContent = hasErrors ? t('calltree_status_err') : t('calltree_status_ok')
      header.appendChild(badge)

      const body = document.createElement('div'); body.className = 'ct-assistant-body'

      // 文本内容
      const textParts = assistant.content.replace(/⟪[^⟫]*⟫[\s\S]*?⟪\/[^⟫]*⟫/g, '').replace(/\s+/g, ' ').trim()
      if (textParts) {
        const textEl = document.createElement('div'); textEl.className = 'ct-msg-text'
        textEl.textContent = textParts.slice(0, 400) + (textParts.length > 400 ? '…' : '')
        body.appendChild(textEl)
      }

      // 工具调用节点
      if (assistant.toolCalls && assistant.toolCalls.length > 0) {
        const toolsSection = document.createElement('div'); toolsSection.className = 'ct-tools-section'
        for (const call of assistant.toolCalls) toolsSection.appendChild(renderToolNode(call))
        body.appendChild(toolsSection)
      }

      // 折叠
      const colBtn = document.createElement('button'); colBtn.className = 'ct-collapse-btn'; colBtn.textContent = '▼'
      colBtn.style.marginLeft = 'auto'
      colBtn.addEventListener('click', () => {
        const c = body.classList.toggle('ct-collapsed'); colBtn.textContent = c ? '▶' : '▼'
      })
      header.appendChild(colBtn)

      card.appendChild(header)
      if (body.children.length > 0) card.appendChild(body)
      turnEl.appendChild(card)
    }

    calltreeArea.appendChild(turnEl)
  })
}

function switchRightPane(pane: 'messages' | 'calltree'): void {
  viewTabMessages?.classList.toggle('active', pane === 'messages')
  viewTabCalltree?.classList.toggle('active', pane === 'calltree')
  msgArea.style.display = pane === 'messages' ? '' : 'none'
  if (calltreeArea !== null) calltreeArea.classList.toggle('visible', pane === 'calltree')
  if (pane === 'calltree') renderCallTree()
  else updateScrollBottomBtn()
}

viewTabMessages?.addEventListener('click', () => { switchRightPane('messages') })
viewTabCalltree?.addEventListener('click', () => { switchRightPane('calltree') })

// Ctrl+Shift+Left/Right 切换标签页
document.addEventListener('keydown', (e) => {
  if (matchHotkey('tab_prev', e)) {
    e.preventDefault()
    if (activeTabId === null || openTabs.length <= 1) return
    const idx = openTabs.findIndex((t) => t.sessionId === activeTabId)
    const prev = openTabs[idx - 1]
    if (prev !== undefined) void switchToTab(prev.sessionId)
  } else if (matchHotkey('tab_next', e)) {
    e.preventDefault()
    if (activeTabId === null || openTabs.length <= 1) return
    const idx = openTabs.findIndex((t) => t.sessionId === activeTabId)
    const next = openTabs[idx + 1]
    if (next !== undefined) void switchToTab(next.sessionId)
  }
})

// ── 选中会话时维护标签页 / 搜索栏 ──────────────────────────────────────────

const origSelectSession = selectSession
selectSession = async (s: SessionSummaryDto): Promise<void> => {
  closeSearchBar()       // T2.10: 切换会话时关闭搜索栏
  pushTab(s)             // T2.10: 维护标签页
  viewModeBar?.classList.add('visible')   // 选中会话后显示 消息/调用树 切换
  switchRightPane('messages')             // 新会话默认回到消息视图
  await origSelectSession(s)
}

window.addEventListener('DOMContentLoaded', () => {
  void invoke<{ ok: boolean; client: string; version: string }>('hello').then((info) => {
    if (info.ok) {
      statusConn.textContent = t('connected')
      statusConn.className = ''
    }
  })
  void loadSessions()

  // 手动刷新按钮
  const refreshBtn = document.getElementById('refresh-btn') as HTMLButtonElement
  refreshBtn.addEventListener('click', () => { void loadSessions() })

  // F5 快捷键刷新
  document.addEventListener('keydown', (e) => {
    if (matchHotkey('refresh', e)) { e.preventDefault(); void loadSessions() }
  })

  // 3 秒自动刷新会话列表（不打断当前选中状态）
  setInterval(() => { void loadSessions() }, 3_000)

  // ── 启动时应用持久化设置（主题/字号/字体/语言）──────────────────────
  applyTheme(appSettings.theme)
  applyFontSize(appSettings.fontSize)
  applyFonts(appSettings)
  applyI18n()
})

// ── 标签页（T2.10）────────────────────────────────────────────────────────

function renderTabBar(): void {
  tabBar.innerHTML = ''
  for (const tab of openTabs) {
    const tabEl = document.createElement('div')
    tabEl.className = 'tab' + (tab.sessionId === activeTabId ? ' active' : '')
    tabEl.dataset['sid'] = tab.sessionId

    const titleEl = document.createElement('span')
    titleEl.className = 'tab-title'
    titleEl.textContent = tab.title
    tabEl.appendChild(titleEl)

    const closeBtn = document.createElement('button')
    closeBtn.className = 'tab-close'
    closeBtn.textContent = '×'
    closeBtn.title = t('close_tab')
    closeBtn.addEventListener('click', (e) => { e.stopPropagation(); removeTab(tab.sessionId) })
    tabEl.appendChild(closeBtn)

    tabEl.addEventListener('click', () => { void switchToTab(tab.sessionId) })
    // 右键菜单：关闭左侧/右侧/其他
    tabEl.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      showTabCtxMenu(e, tab.sessionId)
    })
    tabBar.appendChild(tabEl)
  }
}

// ── 标签页右键菜单 ────────────────────────────────────────────────────────

const tabCtxMenu = document.getElementById('tab-ctx-menu') as HTMLElement

function showTabCtxMenu(e: MouseEvent, sessionId: string): void {
  const idx = openTabs.findIndex((t) => t.sessionId === sessionId)
  if (idx === -1) return

  // 更新菜单项可见性
  document.getElementById('tab-ctx-close-left')?.toggleAttribute('hidden', idx === 0)
  document.getElementById('tab-ctx-close-right')?.toggleAttribute('hidden', idx === openTabs.length - 1)
  document.getElementById('tab-ctx-close-others')?.toggleAttribute('hidden', openTabs.length <= 1)

  tabCtxMenu.style.display = 'block'
  // 菜单定位：不超出窗口边界
  const x = Math.min(e.clientX, window.innerWidth - 180)
  const y = Math.min(e.clientY, window.innerHeight - 160)
  tabCtxMenu.style.left = `${String(x)}px`
  tabCtxMenu.style.top = `${String(y)}px`
}

function hideTabCtxMenu(): void {
  tabCtxMenu.style.display = 'none'
}

document.addEventListener('click', hideTabCtxMenu)
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideTabCtxMenu() })

/** 关闭目标标签一侧的所有标签（不含目标本身） */
function closeTabsAside(sessionId: string, side: 'left' | 'right' | 'others'): void {
  const idx = openTabs.findIndex((t) => t.sessionId === sessionId)
  if (idx === -1) return
  const toRemove =
    side === 'left' ? openTabs.slice(0, idx)
    : side === 'right' ? openTabs.slice(idx + 1)
    : openTabs.filter((_, i) => i !== idx)
  for (const t of toRemove) {
    const i = openTabs.findIndex((x) => x.sessionId === t.sessionId)
    if (i !== -1) openTabs.splice(i, 1)
  }
  // 若活动标签被关闭，切到目标标签
  if (!openTabs.some((t) => t.sessionId === activeTabId)) {
    void switchToTab(sessionId)
  }
  renderTabBar()
}

document.getElementById('tab-ctx-close-left')?.addEventListener('click', () => {
  if (activeTabId !== null) closeTabsAside(activeTabId, 'left')
  hideTabCtxMenu()
})
document.getElementById('tab-ctx-close-right')?.addEventListener('click', () => {
  if (activeTabId !== null) closeTabsAside(activeTabId, 'right')
  hideTabCtxMenu()
})
document.getElementById('tab-ctx-close-others')?.addEventListener('click', () => {
  if (activeTabId !== null) closeTabsAside(activeTabId, 'others')
  hideTabCtxMenu()
})

// Ctrl+W 关闭当前标签
document.addEventListener('keydown', (e) => {
  if (matchHotkey('close_tab', e)) {
    e.preventDefault()
    if (activeTabId !== null) removeTab(activeTabId)
  }
})

function pushTab(s: SessionSummaryDto): void {
  const existing = openTabs.find((t) => t.sessionId === s.sessionId)
  if (existing === undefined) {
    if (openTabs.length >= 8) openTabs.shift()
    openTabs.push({ sessionId: s.sessionId, title: sessionTitle(s) })
  } else {
    existing.title = sessionTitle(s)
  }
  activeTabId = s.sessionId
  renderTabBar()
}

function removeTab(sessionId: string): void {
  const idx = openTabs.findIndex((t) => t.sessionId === sessionId)
  if (idx === -1) return
  openTabs.splice(idx, 1)
  if (activeTabId === sessionId) {
    const next = openTabs[idx] ?? openTabs[idx - 1]
    if (next !== undefined) {
      void switchToTab(next.sessionId)
    } else {
      activeTabId = null
      selectedId = null
      setActiveSessionId(null)
      msgArea.innerHTML = `<div class="empty-state"><div class="hint">${t('empty_hint')}</div></div>`
      headerTitle.textContent = t('select_session')
      headerTitle.style.color = 'var(--text-dim)'
      headerCwd.textContent = ''
    }
  }
  renderTabBar()
}

async function switchToTab(sessionId: string): Promise<void> {
  activeTabId = sessionId
  renderTabBar()
  try {
    const session = await invoke<SessionSummaryDto>('get_session', { sessionId })
    await origSelectSession(session)
  } catch {
    removeTab(sessionId)
  }
}

// ── 命令面板（T2.10）Ctrl+K ────────────────────────────────────────────────

let cmdSessions: SessionSummaryDto[] = []
let cmdIdx = 0

async function openCmdPalette(): Promise<void> {
  try {
    const { sessions } = await invoke<{ sessions: SessionSummaryDto[] }>('list_sessions', { includeArchived: false })
    cmdSessions = sessions
  } catch {
    cmdSessions = []
  }
  cmdInput.value = ''
  cmdIdx = 0
  renderCmdResults('')
  cmdPalette.classList.add('visible')
  cmdInput.focus()
}

function closeCmdPalette(): void {
  cmdPalette.classList.remove('visible')
}

function renderCmdResults(query: string): void {
  const q = query.toLowerCase().trim()
  const filtered = (q === ''
    ? cmdSessions.slice(0, 12)
    : cmdSessions.filter((s) => {
        const hay = `${sessionTitle(s)} ${s.cwd} ${s.firstPrompt ?? ''}`.toLowerCase()
        return hay.includes(q)
      }).slice(0, 12))
  cmdIdx = Math.min(cmdIdx, Math.max(0, filtered.length - 1))

  cmdResults.innerHTML = ''
  if (filtered.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'cmd-empty'
    empty.textContent = t('no_match_session')
    cmdResults.appendChild(empty)
    return
  }
  filtered.forEach((s, i) => {
    const item = document.createElement('div')
    item.className = 'cmd-item' + (i === cmdIdx ? ' active' : '')
    const t = document.createElement('div')
    t.className = 'cmd-item-title'
    t.textContent = sessionTitle(s)
    const c = document.createElement('div')
    c.className = 'cmd-item-cwd'
    c.textContent = s.cwd
    item.appendChild(t)
    item.appendChild(c)
    item.addEventListener('click', () => { closeCmdPalette(); void selectSession(s) })
    cmdResults.appendChild(item)
  })
}

cmdInput.addEventListener('input', () => { cmdIdx = 0; renderCmdResults(cmdInput.value) })
cmdInput.addEventListener('keydown', (e) => {
  const items = Array.from(cmdResults.querySelectorAll<HTMLElement>('.cmd-item'))
  if (e.key === 'ArrowDown') {
    e.preventDefault(); cmdIdx = Math.min(cmdIdx + 1, items.length - 1)
    renderCmdResults(cmdInput.value)
    items[cmdIdx]?.scrollIntoView({ block: 'nearest' })
  } else if (e.key === 'ArrowUp') {
    e.preventDefault(); cmdIdx = Math.max(cmdIdx - 1, 0)
    renderCmdResults(cmdInput.value)
    items[cmdIdx]?.scrollIntoView({ block: 'nearest' })
  } else if (e.key === 'Enter') {
    items[cmdIdx]?.click()
  } else if (e.key === 'Escape') {
    closeCmdPalette()
  }
})
document.addEventListener('keydown', (e) => {
  if (matchHotkey('cmd_palette', e)) { e.preventDefault(); void openCmdPalette() }
})

// ── 会话内搜索（T2.10）Ctrl+F ─────────────────────────────────────────────

let searchMatchEls: HTMLElement[] = []
let searchMatchIdx = -1

function openSearchBar(): void {
  searchBar.style.display = 'flex'
  searchBarInput.focus()
  searchBarInput.select()
}

function closeSearchBar(): void {
  if (searchBar.style.display === 'none' || searchBar.style.display === '') return
  searchBar.style.display = 'none'
  searchMatchEls = []; searchMatchIdx = -1; searchBarCount.textContent = ''
  reRenderMessages()   // 还原高亮
}

function applySearchHighlights(query: string): void {
  reRenderMessages()   // 先还原干净 DOM
  if (query.trim() === '') { searchMatchEls = []; searchMatchIdx = -1; searchBarCount.textContent = ''; return }
  const q = query.toLowerCase()
  for (const msgEl of Array.from(msgArea.querySelectorAll<HTMLElement>('.msg'))) {
    walkAndHighlight(msgEl, q)
  }
  searchMatchEls = Array.from(msgArea.querySelectorAll<HTMLElement>('.search-highlight'))
  searchBarCount.textContent = searchMatchEls.length === 0 ? t('no_match') : `1/${String(searchMatchEls.length)}`
  if (searchMatchEls.length > 0) { searchMatchIdx = 0; jumpMatch(0) }
}

function walkAndHighlight(el: Element, q: string): void {
  if (el.classList.contains('code-body')) return
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? ''
      const lower = text.toLowerCase()
      let last = 0; let pos: number
      const frag = document.createDocumentFragment()
      while ((pos = lower.indexOf(q, last)) !== -1) {
        if (pos > last) frag.appendChild(document.createTextNode(text.slice(last, pos)))
        const span = document.createElement('span')
        span.className = 'search-highlight'
        span.textContent = text.slice(pos, pos + q.length)
        frag.appendChild(span)
        last = pos + q.length
      }
      if (last > 0) {
        if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)))
        el.replaceChild(frag, node)
      }
    } else if (node instanceof Element) {
      walkAndHighlight(node, q)
    }
  }
}

function jumpMatch(idx: number): void {
  if (searchMatchEls.length === 0) return
  for (const m of searchMatchEls) m.classList.remove('active')
  const target = searchMatchEls[idx]
  if (target === undefined) return
  target.classList.add('active')
  target.scrollIntoView({ block: 'center', behavior: 'smooth' })
  searchBarCount.textContent = `${String(idx + 1)}/${String(searchMatchEls.length)}`
}

searchBarInput.addEventListener('input', () => { applySearchHighlights(searchBarInput.value) })
searchBarInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault()
    if (searchMatchEls.length === 0) return
    if (e.shiftKey) {
      searchMatchIdx = (searchMatchIdx - 1 + searchMatchEls.length) % searchMatchEls.length
    } else {
      searchMatchIdx = (searchMatchIdx + 1) % searchMatchEls.length
    }
    jumpMatch(searchMatchIdx)
  } else if (e.key === 'Escape') { closeSearchBar() }
})
searchBarPrev.addEventListener('click', () => {
  if (searchMatchEls.length > 0) {
    searchMatchIdx = (searchMatchIdx - 1 + searchMatchEls.length) % searchMatchEls.length
    jumpMatch(searchMatchIdx)
  }
})
searchBarNext.addEventListener('click', () => {
  if (searchMatchEls.length > 0) {
    searchMatchIdx = (searchMatchIdx + 1) % searchMatchEls.length
    jumpMatch(searchMatchIdx)
  }
})
searchBarClose.addEventListener('click', () => { closeSearchBar() })
document.addEventListener('keydown', (e) => {
  if (matchHotkey('find_in_session', e) && selectedId !== null) {
    e.preventDefault(); openSearchBar()
  }
})

// ── 全文搜索（侧栏，合并自 T3.2 全局搜索）────────────────────────────────────

/** 侧栏全文搜索：调用 search_messages，按 sessionId 分组，渲染匹配会话 */
async function searchFullText(query: string): Promise<void> {
  const q = query.trim()
  if (q === '') { void loadSessions(); return }
  sessionList.innerHTML = `<li class="session-empty">${t('searching')}</li>`
  try {
    const { hits } = await invoke<{ hits: Array<{ messageId: string; sessionId: string; snippet: string }> }>(
      'search_messages', { query: q, limit: 50 }
    )
    // 按 sessionId 去重，保留首条 snippet
    const snippetMap = new Map<string, string>()
    for (const h of hits) {
      if (!snippetMap.has(h.sessionId)) snippetMap.set(h.sessionId, h.snippet)
    }
    if (snippetMap.size === 0) {
      sessionList.innerHTML = `<li class="session-empty">${t('no_match_msg')}</li>`
      sessionCount.textContent = '0'
      return
    }
    // 解析会话：先查缓存，再 fallback get_session
    const sessions: SessionSummaryDto[] = []
    for (const sid of snippetMap.keys()) {
      const cached = lastSessions.find((s) => s.sessionId === sid)
      if (cached !== undefined) {
        sessions.push(cached)
      } else {
        try {
          const s = await invoke<SessionSummaryDto>('get_session', { sessionId: sid })
          sessions.push(s)
        } catch { /* session gone */ }
      }
    }
    renderSessions(sessions, snippetMap)
    sessionCount.textContent = String(sessions.length)
  } catch {
    sessionList.innerHTML = `<li class="session-empty">${t('search_failed')}</li>`
  }
}

// ── 设置栏（T3.9）—— 已抽取至 settings.ts，此处只注入回调 ──────────────────

initSettingsPanel({
  onViewModeChange: (mode) => {
    setViewMode(mode)
    reRenderMessages()
  },
  onFilterUserOnlyChange: (val) => { filterUserOnly = val },
  loadSessions: () => { void loadSessions() },
  renderSessions: () => { renderSessions(lastSessions) },
  promptDialog: (label, current) => showInputDialog(label, current),
})
setViewMode(appSettings.viewMode)
