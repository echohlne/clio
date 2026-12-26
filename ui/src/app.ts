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
  initSettingsPanel, matchHotkey, closeAllPopovers, loadTagRegistry,
  syncTagRegistryFromRust,
} from './settings.ts'
import {
  VIRTUAL_CHUNK, appendMsg, fmtBytes, setViewMode,
  resetLastRenderedDate, getLastRenderedDate, setLastRenderedDate,
  DISPLAY_TZ, exportParts, renderMarkdownHtml,
} from './message-render.ts'
import { invoke } from '@tauri-apps/api/core'
import { t, applyI18n } from './i18n.ts'
import { createCallTree } from './call-tree.ts'


interface SessionSummaryDto {
  sessionId: string
  cwd: string
  summary: string | null
  firstPrompt: string | null
  customTitle: string | null
  tags: string[]
  gitBranch?: string | null
  extra?: Record<string, unknown>
  lastModified: number
  createdAt: number
  archived: boolean
  pinned?: boolean
  fileSize: number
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
  /** 本页第一条消息的绝对 offset（服务端提供，分页以它为准） */
  offset?: number
}

// ── 状态 ──────────────────────────────────────────────────────────────────

let selectedId: string | null = null
let ctxTarget: SessionSummaryDto | null = null
let filterUserOnly = appSettings.filterUserOnly
let searchQuery = ''
let lastSessions: SessionSummaryDto[] = []
let searchActive = false
let lastListSig = ''
let pendingJump: { sessionId: string; uuid: string } | null = null
/** 标签过滤：点击标签名后激活，空集 = 不过滤 */
let filterTags: Set<string> = new Set()
/** 标签过滤模式：AND = 会话必须含所有选中标签；OR = 含任意一个即可 */
let filterTagMode: 'AND' | 'OR' = 'OR'

/** 全文搜索片段（带命中消息 uuid，可点击跳转） */
interface SearchSnippet { snippet: string; messageId: string }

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

/** 贴底状态：打开会话时置 true；用户主动上滚后置 false，之后不再自动跟随 */
let stickToBottom = true
/** 打开会话 / 程序化滚动期间，滚动事件不允许把贴底状态改掉 */
let suppressStickUpdate = false

/** 贴底校正：立即 + 下一帧 + 后续两拍各来一次，吸收异步布局
 *  （token 胶囊回填把头部撑高一行、图片加载、字体替换都会在滚动之后改高度） */
function requestStick(): void {
  if (!stickToBottom) return
  const apply = (): void => {
    if (!stickToBottom || selectedId === null) return
    msgArea.scrollTop = msgArea.scrollHeight
    updateScrollBottomBtn()
  }
  apply()
  requestAnimationFrame(apply)
  setTimeout(apply, 0)
  setTimeout(apply, 120)
}

if (scrollBottomBtn != null) {
  scrollBottomBtn.addEventListener('click', () => {
    stickToBottom = true
    msgArea.scrollTo({ top: msgArea.scrollHeight, behavior: 'smooth' })
    if (selectedId !== null) vs().unreadCount = 0
    updateScrollBottomBtn()
  })
  // 滚动时更新可见性 + 到底时清零未读 + 维护贴底状态
  msgArea.addEventListener('scroll', () => {
    const atBottom = msgArea.scrollHeight - msgArea.scrollTop - msgArea.clientHeight < 60
    if (!suppressStickUpdate) stickToBottom = atBottom
    if (atBottom && selectedId !== null) vs().unreadCount = 0
    updateScrollBottomBtn()
  })
}

// 消息区可视高度变化（头部换行、窗口缩放）与图片加载完成后继续贴底
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(() => { requestStick() }).observe(msgArea)
}
msgArea.addEventListener('load', () => { requestStick() }, true)

function sessionTitle(s: SessionSummaryDto): string {
  return sessionDisplayTitle(s)
}

/** 会话头信息胶囊统一重绘（从 dataset 读各段，多个异步回调都调这个，不互相覆盖） */
function renderMetaEl(el: HTMLElement): void {
  const segs: Array<[string, string, string]> = []
  const add = (key: string, label: string, cls = ''): void => {
    const v = el.dataset[key]
    if (v !== undefined && v !== '') segs.push([label, v, cls])
  }
  add('start', t('meta_start'))
  add('mod', t('meta_last_active'))
  add('size', t('meta_size'))
  add('count', t('meta_count'))
  add('token', t('meta_tokens'), ' tok')
  el.textContent = ''
  for (const [k, v, cls] of segs) {
    const chip = document.createElement('span')
    chip.className = `sh-chip${cls}`
    const ks = document.createElement('span')
    ks.className = 'sh-chip-k'
    ks.textContent = k
    const vs = document.createElement('span')
    vs.className = 'sh-chip-v'
    vs.textContent = v
    chip.append(ks, vs)
    el.appendChild(chip)
  }
}

/** 会话按最后活动时间分组（列表已按 lastModified 降序，分组随首条变化插入）*/
function sessionGroupKey(ms: number): string {
  const now = new Date()
  const dayMs = 86_400_000
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  if (ms >= startOfToday) return 'session_group_today'
  if (ms >= startOfToday - dayMs) return 'session_group_yesterday'
  const dow = (now.getDay() + 6) % 7 // 周一 = 0
  if (ms >= startOfToday - dow * dayMs) return 'session_group_week'
  if (ms >= new Date(now.getFullYear(), now.getMonth(), 1).getTime()) return 'session_group_month'
  return 'session_group_older'
}

// ── 会话列表渲染 ───────────────────────────────────────────────────────────

/** Git 分支：Rust 侧放在 Session.extra.gitBranch（只在有值时写入），不是顶层字段 */
function sessionBranch(s: SessionSummaryDto): string | null {
  const extra = (s as unknown as { extra?: Record<string, unknown> }).extra
  const b = extra?.['gitBranch']
  return typeof b === 'string' && b !== '' ? b : null
}

function buildSessionItem(s: SessionSummaryDto, snippetMap?: Map<string, SearchSnippet>): HTMLLIElement {
  const li = document.createElement('li')
  const isActive = (Date.now() - s.lastModified) < 60_000
  li.className = 'session-item'
    + (s.archived ? ' archived' : '')
    + (s.pinned ? ' pinned' : '')
    + (s.sessionId === selectedId ? ' selected' : '')
    + (isActive ? ' active' : '')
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
  const branch = sessionBranch(s)
  const branchHtml = branch !== null
    ? `<span class="session-branch" title="Git 分支：${escapeHtml(branch)}">${escapeHtml(branch)}</span>`
    : ''
  const activeDot = isActive
    ? '<span class="session-active-dot" title="活跃中（60s内有修改）"></span>'
    : ''
  const hit = snippetMap?.get(s.sessionId)
  const snippetHtml = hit !== undefined
    ? `<div class="session-snippet">${escapeHtml(hit.snippet.slice(0, 160))}</div>`
    : ''
  const pinBadge = s.pinned ? '<span class="session-pin-badge" title="已置顶">📌</span>' : ''
  li.innerHTML = `
    <div class="session-title-row">
      ${activeDot}${pinBadge}<span class="session-title">${escapeHtml(sessionTitle(s))}</span>
      <span class="session-time session-modified">${relativeTime(s.lastModified)}</span>
    </div>
    <div class="session-sub">
      <span class="session-cwd" title="${escapeHtml(s.cwd)}">${escapeHtml(cwd)}</span>
      <span class="session-start" title="开始时间">${startStr}</span>
    </div>
    ${snippetHtml}
    <div class="session-meta">
      ${branchHtml}
      ${originBadge}
      ${(s.tags ?? []).map((t) => `<span class="session-tag" style="${tagColor(t)}" data-tag="${escapeHtml(t)}">${escapeHtml(t)}</span>`).join('')}
    </div>
  `
  li.addEventListener('click', (e) => {
    // 标签 chip 有自己的委托处理（切换标签过滤）；点击 chip 不能顺带打开会话
    if ((e.target as HTMLElement).closest('[data-tag]') !== null) return
    pendingJump = hit !== undefined ? { sessionId: s.sessionId, uuid: hit.messageId } : null
    void selectSession(s)
  })
  li.addEventListener('contextmenu', (e) => { e.preventDefault(); showCtxMenu(e, s) })
  return li
}

/** 标签过滤是否命中当前会话 */
function tagFilterMatch(s: SessionSummaryDto): boolean {
  if (filterTags.size === 0) return true
  const tags = s.tags ?? []
  if (filterTagMode === 'AND') {
    for (const ft of filterTags) if (!tags.includes(ft)) return false
    return true
  }
  return tags.some((t) => filterTags.has(t))
}

/** 列表数据签名：没变就不重绘（否则每 3 秒重建整张列表，打断 hover / 滚动 / 选中） */
function listSignature(list: SessionSummaryDto[]): string {
  const head = `${selectedId ?? ''}|${appSettings.filterArchived ? '1' : '0'}|${[...filterTags].join(',')}|${filterTagMode}`
  return head + '|' + list.map((s) => [
    s.sessionId, s.lastModified, s.archived ? 1 : 0, s.pinned ? 1 : 0, s.customTitle ?? '',
    (s.tags ?? []).join(','), s.isHumanInitiated ? 1 : 0, s.fileSize,
  ].join(':')).join('|')
}

function renderSessions(list: SessionSummaryDto[], snippetMap?: Map<string, SearchSnippet>): void {
  // 标签过滤先于分组应用
  const filtered = filterTags.size > 0 ? list.filter(tagFilterMatch) : list
  sessionList.innerHTML = ''
  if (filtered.length === 0) {
    sessionList.innerHTML = `<li class="session-empty">${t('no_sessions')}</li>`
    return
  }

  // 置顶分组独立放顶部
  const pinned = filtered.filter((s) => s.pinned)
  const rest = filtered.filter((s) => !s.pinned)

  if (pinned.length > 0) {
    const head = document.createElement('li')
    head.className = 'session-group'
    head.textContent = t('session_group_pinned')
    sessionList.appendChild(head)
    for (const s of pinned) {
      try { sessionList.appendChild(buildSessionItem(s, snippetMap)) }
      catch (err) { console.warn('[clio] skip', s.sessionId, err) }
    }
  }

  let lastGroup = ''
  for (const s of rest) {
    const group = sessionGroupKey(s.lastModified)
    if (group !== lastGroup) {
      lastGroup = group
      const head = document.createElement('li')
      head.className = 'session-group'
      head.textContent = t(group)
      sessionList.appendChild(head)
    }
    try { sessionList.appendChild(buildSessionItem(s, snippetMap)) }
    catch (err) { console.warn('[clio] skip', s.sessionId, err) }
  }
}

// ── 加载会话列表 ──────────────────────────────────────────────────────────

async function loadSessions(): Promise<void> {
  // 全文搜索进行中：不能再按名称过滤后整表重绘，那会把搜索结果覆盖掉
  if (searchActive) return
  try {
    const opts: { includeArchived?: boolean; search?: string } = {}
    if (appSettings.filterArchived) opts.includeArchived = true
    if (searchQuery.trim()) opts.search = searchQuery.trim()

    const { sessions: rawList, total: rawTotal } = await invoke<{ sessions: SessionSummaryDto[]; total: number }>('list_sessions', opts)
    const list = filterUserOnly ? rawList.filter((s) => s.isHumanInitiated) : rawList
    const total = filterUserOnly ? list.length : rawTotal

    lastSessions = list
    const sig = listSignature(list)
    if (sig !== lastListSig) {
      lastListSig = sig
      renderSessions(list)
    }
    sessionCount.textContent = String(total)
    statusCountEl.textContent = `共 ${String(total)} 条`
    statusConn.textContent = t('connected')
    statusConn.className = ''
    renderStatsPanel(list)

    // 无条件尝试拉新消息：lastModified 信号不可靠（SDK 读文件时间戳滞后），
    // reloadCurrentSession 本身很轻（一次 IPC，无新消息立即返回空页），每3秒直接查最稳。
    // 用户上滚（stickToBottom=false）时也拉：reloadCurrentSession 里对非贴底
    // 分支只累计 unreadCount、不动滚动位置——否则未读计数永远为 0（3.1）
    if (selectedId !== null) {
      const updated = list.find((s) => s.sessionId === selectedId)
      if (updated !== undefined) {
        void reloadCurrentSession(updated)
        // 调用树停留时也跟随轮询刷新（补 3.7 缺口：之前只在切换面板时刷一次）
        if (calltreeArea?.classList.contains('visible')) {
          callTree?.render()
        }
      }
    }
  } catch {
    // 签名必须重置：否则下次成功轮询算出同样的签名 → 跳过重绘，列表永远停在「加载失败」
    lastListSig = ''
    sessionCount.textContent = '—'
    sessionList.innerHTML = `<li class="session-empty">${t('loading_failed')}</li>`
    statusConn.textContent = t('disconnected')
    statusConn.className = 'disconnected'
  }
}

// 相对时间自动刷新（30s）：仅重渲染缓存的列表数据，不重新拉取。
// 右键菜单打开或搜索框聚焦时跳过，避免打断交互。
setInterval(() => {
  if (searchActive) return
  if (ctxMenu.style.display === 'block') return
  if (document.activeElement === searchInput) return
  if (lastSessions.length > 0) renderSessions(lastSessions)
}, 30_000)

// ── 会话统计面板：今天 / 本周汇总 + 活跃时段热力图 ──────────────────────────

function renderStatsPanel(list: SessionSummaryDto[]): void {
  const wrap = document.getElementById('stats-panel')
  if (wrap === null) return
  wrap.innerHTML = ''
  if (list.length === 0) { wrap.style.display = 'none'; return }
  wrap.style.display = ''

  const now = new Date()
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startWeek = startToday - 6 * 86_400_000
  const today = list.filter((s) => s.lastModified >= startToday)
  const week = list.filter((s) => s.lastModified >= startWeek)
  const weekActive = week.filter((s) => !s.archived).length

  // 活跃时段热力图：按 0-23 小时统计本周会话数
  const hourBuckets = new Array<number>(24).fill(0)
  for (const s of week) {
    const d = new Date(s.lastModified)
    hourBuckets[d.getHours()] = (hourBuckets[d.getHours()] ?? 0) + 1
  }
  const maxHour = Math.max(1, ...hourBuckets)
  // 最活跃时段（取计数最高的首个小时）
  let peakHour = -1; let peakVal = 0
  hourBuckets.forEach((v, h) => { if (v > peakVal) { peakVal = v; peakHour = h } })

  const row = document.createElement('div')
  row.className = 'stats-row'
  const cell = (val: string, lbl: string, cls = ''): HTMLElement => {
    const c = document.createElement('span')
    c.className = `stats-cell${cls ? ' ' + cls : ''}`
    const v = document.createElement('span')
    v.className = 'stats-val'
    v.textContent = val
    const l = document.createElement('span')
    l.className = 'stats-lbl'
    l.textContent = lbl
    c.append(v, l)
    return c
  }
  row.append(
    cell(String(today.length), '今天'),
    cell(String(weekActive), '本周活跃'),
    peakHour >= 0 ? cell(`${String(peakHour)}:00`, '最活跃') : cell('—', '最活跃'),
  )
  wrap.appendChild(row)

  // 热力图（24 格，颜色深浅表示会话数）
  const heat = document.createElement('div')
  heat.className = 'stats-heatmap'
  heat.title = '本周会话按小时分布'
  for (let h = 0; h < 24; h++) {
    const seg = document.createElement('span')
    const v = hourBuckets[h] ?? 0
    seg.className = `stats-heat-seg${v > 0 ? ' has' : ''}`
    const alpha = v > 0 ? Math.max(0.25, Math.round(v / maxHour * 100) / 100) : 0
    seg.style.background = v > 0 ? `color-mix(in srgb, var(--accent) ${String(Math.round(alpha * 100))}%, transparent)` : 'transparent'
    seg.title = `${String(h)}:00 · ${String(v)} 个会话`
    heat.appendChild(seg)
  }
  wrap.appendChild(heat)
}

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
    applyHighlightsToLoaded()   // 新消息可能正是命中，重打高亮
    if (stickToBottom) {
      requestStick()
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
  // 新会话默认贴底；渲染期间不让滚动事件把贴底状态改掉
  stickToBottom = true
  suppressStickUpdate = true

  // 更新右侧标题
  const title = sessionTitle(s)
  headerTitle.textContent = title
  headerTitle.title = title
  headerTitle.classList.remove('is-empty')
  headerCwd.textContent = s.cwd
  headerCwd.title = s.cwd

  // 更新会话头信息胶囊（统一用 dataset 存各段，避免多个异步回调相互覆盖）
  const metaEl = document.getElementById('session-header-meta')
  if (metaEl !== null) {
    const startStr = new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit',
      hour12: false, timeZone: DISPLAY_TZ,
    }).format(new Date(s.createdAt)).replace(/\//g, '-')
    const modStr = relativeTime(s.lastModified)
    metaEl.dataset['start'] = startStr
    metaEl.dataset['mod']   = modStr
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
      requestStick()   // token 胶囊可能把头部撑高一行，重新贴底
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

  // 更新 meta 胶囊的消息条数（由 get_last_messages 的 totalCount 触发）
  if (metaEl !== null && page.totalCount !== undefined) {
    metaEl.dataset['count'] = String(page.totalCount)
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
  requestStick()
  renderTurnMinimap(currentMessages)
  setTimeout(() => { suppressStickUpdate = false }, 200)
}

// ── 轮次小地图 + 跳到第 N 轮 ─────────────────────────────────────────────────

/** 从已加载消息里计算轮次（每条用户输入开启一轮）及其锚点消息 uuid */
function computeTurns(msgs: MessageDto[]): Array<{ index: number; uuid: string; prompt: string }> {
  const turns: Array<{ index: number; uuid: string; prompt: string }> = []
  let n = 0
  for (const m of msgs) {
    if (m.type !== 'user') continue
    // 跳过系统注入 / 纯工具结果（分类为可见用户输入才算一轮）
    const cls = classifyMessage(m)
    if (cls.kind !== 'UserInput') continue
    n++
    turns.push({ index: n, uuid: m.uuid, prompt: (typeof m.content === 'string' ? m.content : '').slice(0, 60) })
  }
  return turns
}

/** 渲染右侧轮次小地图：一格一轮，点击跳到对应消息 */
function renderTurnMinimap(msgs: MessageDto[]): void {
  const bar = document.getElementById('turn-minimap')
  if (bar === null) return
  bar.innerHTML = ''
  const turns = computeTurns(msgs)
  if (turns.length < 2) { bar.style.display = 'none'; return }
  bar.style.display = ''
  for (const turn of turns) {
    const seg = document.createElement('button')
    seg.type = 'button'
    seg.className = 'turn-mm-seg'
    seg.title = `第 ${String(turn.index)} 轮：${turn.prompt}`
    seg.addEventListener('click', () => { void jumpToMessage(turn.uuid) })
    bar.appendChild(seg)
  }
}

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

async function loadMessages(sessionId: string, cursor: string | null, append: boolean, pageSize = 50): Promise<void> {
  try {
    const page = await invoke<MessagePageDto>('get_messages', { sessionId, cursor, pageSize })
    const st = getViewState(sessionId)

    if (!append) {
      // 非 append 路径（selectSession 已改用 getLastMessages，此路径目前仅作备用）
      setWindow(st, page.messages, typeof page.offset === 'number' ? page.offset : decodeCursorOffset(cursor))
      msgArea.innerHTML = ''
      if (page.messages.length === 0) {
        msgArea.innerHTML = `<div class="empty-state"><div class="hint">${t('no_messages')}</div><div class="empty-state-sub">${t('empty_sub')}</div></div>`
      }
    } else {
      // "加载更早"：prepend 到顶部（在当前最早消息之前插入，日期分隔从最旧日期重算）
      const prevScrollHeight = msgArea.scrollHeight
      // offset 以服务端返回为准；cursor 只用来发请求，客户端不再反推（去重后反推会跳消息）
      const requestedOffset = typeof page.offset === 'number' ? page.offset : decodeCursorOffset(cursor)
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
  requestStick()
  applyHighlightsToLoaded()   // 重渲染后高亮 span 没了，按当前命中重打
}

// ── 右键菜单 ──────────────────────────────────────────────────────────────

function showCtxMenu(e: MouseEvent, s: SessionSummaryDto): void {
  ctxTarget = s
  const archiveItem = document.getElementById('ctx-archive')
  if (archiveItem !== null) {
    archiveItem.textContent = s.archived ? t('ctx_unarchive') : t('ctx_archive')
  }
  const pinItem = document.getElementById('ctx-pin')
  if (pinItem !== null) {
    pinItem.textContent = s.pinned ? t('ctx_unpin') : t('ctx_pin')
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

// ── 标签选择弹窗（注册表里的标签以 chip 呈现，点选切换）────────────────────

function showTagDialog(initialTags: string[], onSave: (tags: string[]) => void): void {
  const overlay = document.getElementById('tag-modal')!
  const chipsEl = document.getElementById('tag-chips')!
  const okBtn = document.getElementById('tag-modal-ok')!
  const cancelBtn = document.getElementById('tag-modal-cancel')!

  const selected = new Set(initialTags)
  const registry = loadTagRegistry()

  function renderChips(): void {
    chipsEl.innerHTML = ''
    if (registry.length === 0) {
      const hint = document.createElement('span')
      hint.className = 'tag-empty-hint'
      hint.textContent = t('tag_registry_empty')
      chipsEl.appendChild(hint)
      return
    }
    for (const def of registry) {
      const chip = document.createElement('button')
      chip.type = 'button'
      const isSel = selected.has(def.name)
      chip.className = 'tag-chip-select' + (isSel ? ' selected' : '')
      const c = def.color
      chip.style.cssText = isSel
        ? `background:${c}33;color:${c};border-color:${c}88`
        : `color:${c};border-color:${c}44`

      // 勾选指示 + 名称
      const checkSpan = document.createElement('span')
      checkSpan.className = 'chip-check'
      checkSpan.textContent = '✓'
      chip.appendChild(checkSpan)
      chip.appendChild(document.createTextNode(def.name))

      chip.addEventListener('click', () => {
        if (selected.has(def.name)) selected.delete(def.name)
        else selected.add(def.name)
        renderChips()
      })
      chipsEl.appendChild(chip)
    }
  }

  function finish(save: boolean): void {
    overlay.classList.remove('visible')
    okBtn.removeEventListener('click', onOk)
    cancelBtn.removeEventListener('click', onCancel)
    overlay.removeEventListener('mousedown', onBackdrop)
    document.removeEventListener('keydown', onEsc)
    if (save) onSave([...selected])
  }
  function onOk() { finish(true) }
  function onCancel() { finish(false) }
  function onBackdrop(e: MouseEvent) { if (e.target === overlay) finish(false) }
  function onEsc(e: KeyboardEvent) { if (e.key === 'Escape') { e.preventDefault(); finish(false) } }

  renderChips()
  overlay.classList.add('visible')

  okBtn.addEventListener('click', onOk)
  cancelBtn.addEventListener('click', onCancel)
  overlay.addEventListener('mousedown', onBackdrop)
  document.addEventListener('keydown', onEsc)
}

document.getElementById('ctx-archive')?.addEventListener('click', () => {
  if (ctxTarget) {
    const shouldArchive = !ctxTarget.archived
    void invoke('archive_session', { sessionId: ctxTarget.sessionId, archived: shouldArchive }).then(() => {
      void loadSessions()
    }).catch((err: unknown) => { showToast(String(err), 'error') })
  }
  hideCtxMenu()
})

document.getElementById('ctx-pin')?.addEventListener('click', () => {
  const target = ctxTarget
  hideCtxMenu()
  if (!target) return
  const shouldPin = !target.pinned
  void invoke('pin_session', { sessionId: target.sessionId, pinned: shouldPin }).then(() => {
    void loadSessions()
  }).catch((err: unknown) => { showToast(String(err), 'error') })
})

// ── 导出为 HTML ────────────────────────────────────────────────────────────

function buildExportHtml(s: SessionSummaryDto, messages: MessageDto[]): string {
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
    // 复用渲染层的片段拆分：正文走 markdown，工具 / 推理 / 结果各自成块，
    // 不再把 ⟪tool:…⟫ 内部编码原样写进导出文件
    const body = exportParts(m).map((p) => {
      if (p.kind === 'text') return `<div class="md">${renderMarkdownHtml(p.text)}</div>`
      const label = p.kind === 'think'
        ? t('export_thinking')
        : p.kind === 'tool'
          ? `${t('export_tool_call')}: ${escapeHtml(p.toolName ?? 'tool')}`
          : t('export_tool_result')
      return `<details class="blk blk-${p.kind}"><summary>${label}</summary><pre>${escapeHtml(p.text)}</pre></details>`
    }).join('\n')
    return `<div class="msg ${m.type}"><div class="hdr"><span class="role">${role}</span><span class="ts">${ts}</span></div>${body}</div>`
  }).join('\n')
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>${escapeHtml(title)}</title>
<style>
body{font-family:"Segoe UI","Microsoft YaHei",sans-serif;background:#1a1a24;color:#e2e2f0;margin:0;padding:32px 16px;line-height:1.7}
.headwrap{max-width:920px;margin:0 auto 20px}
h1{font-size:1.25rem;font-weight:600;color:#c9cddd;margin-bottom:6px}
.meta{font-size:.82rem;color:#7d8194;word-break:break-all}
.msg{max-width:920px;margin:0 auto 18px;padding:12px 16px;border-radius:10px;border:1px solid #2e2e3c;overflow-wrap:break-word}
.msg.user{background:rgba(99,102,241,.09);border-left:3px solid rgba(99,102,241,.55)}
.msg.assistant{background:#21212e;border-left:3px solid rgba(68,147,248,.45)}
.msg.system{background:transparent;color:#7d8194;font-size:.85rem;text-align:center;border:none;padding:4px}
.hdr{display:flex;gap:10px;align-items:baseline;margin-bottom:8px}
.role{font-size:.82rem;font-weight:700;color:#6366f1}
.msg.user .role{color:#4493f8}
.ts{font-size:.75rem;color:#9296a6;opacity:.75}
.md{font-size:.95rem}
.md p{margin:.5em 0}
.md h1,.md h2,.md h3,.md h4,.md h5,.md h6{margin:1em 0 .4em;line-height:1.35;color:#e2e2f0}
.md h1{font-size:1.3em;border-bottom:1px solid #2e2e3c;padding-bottom:.25em}
.md h2{font-size:1.15em;border-bottom:1px solid #2e2e3c;padding-bottom:.2em}
.md h3{font-size:1.05em}
.md ul,.md ol{margin:.5em 0;padding-left:1.6em}
.md li{margin:.25em 0}
.md blockquote{margin:.7em 0;padding:.3em .9em;border-left:3px solid #6366f1;background:rgba(99,102,241,.07);border-radius:0 6px 6px 0;color:#c3c6d4}
.md a{color:#8ab4ff;text-decoration:none;border-bottom:1px solid rgba(138,180,255,.4)}
.md strong{color:#ffffff}
.md code{font-family:Consolas,"Cascadia Mono",monospace;font-size:.88em;background:rgba(99,102,241,.14);color:#cba6f7;padding:.1em .4em;border-radius:4px}
.md code.hljs{background:transparent;color:inherit;padding:0}
.md table{border-collapse:collapse;margin:.8em 0;font-size:.9em;display:block;overflow-x:auto}
.md th,.md td{border:1px solid #2e2e3c;padding:5px 10px;text-align:left}
.md th{background:#262635;font-weight:600;white-space:nowrap}
.md hr{border:none;border-top:1px solid #2e2e3c;margin:1.2em 0}
.md img{max-width:100%;border-radius:6px}
.md kbd{font-family:Consolas,monospace;font-size:.85em;padding:.1em .5em;border:1px solid #424258;border-bottom-width:2px;border-radius:4px;background:#272734}
/* 渲染层 fence 输出的代码块结构（div 而非 pre）*/
.code-block{margin:.8em 0;background:#16161f;border:1px solid #2e2e3c;border-left:2px solid #6366f1;border-radius:8px;overflow:hidden}
.code-lang{font-size:.7rem;color:#9296a6;padding:6px 12px 0;font-family:Consolas,monospace}
.code-body{padding:10px 14px;font-family:Consolas,"Cascadia Mono",monospace;font-size:.85rem;line-height:1.6;overflow-x:auto;white-space:pre;color:#adbac7}
.code-copy{display:none}
/* hljs token 色（GitHub Dark，与内置主题一致）*/
.hljs-keyword,.hljs-selector-tag,.hljs-built_in{color:#f47067}
.hljs-string,.hljs-attr,.hljs-template-string{color:#96d0ff}
.hljs-number,.hljs-literal{color:#6bc46d}
.hljs-comment,.hljs-quote{color:#545d68;font-style:italic}
.hljs-variable,.hljs-name{color:#cae8ff}
.hljs-title,.hljs-title.function_,.hljs-title.class_{color:#dcbdfb}
.hljs-type,.hljs-class{color:#f69d50}
.hljs-params{color:#adbac7}
.hljs-operator,.hljs-punctuation{color:#f47067}
.hljs-property{color:#96d0ff}
.hljs-tag{color:#8ddb8c}
.hljs-regexp{color:#96d0ff}
.hljs-symbol,.hljs-bullet{color:#f69d50}
.hljs-section{color:#cae8ff;font-weight:600}
.hljs-attribute{color:#96d0ff}
.hljs-emphasis{font-style:italic}
.hljs-strong{font-weight:700}
.blk{margin:8px 0;border:1px solid #2e2e3c;border-radius:8px;background:#1b1b26}
.blk summary{cursor:pointer;padding:7px 12px;font-size:.8rem;color:#9296a6;user-select:none}
.blk summary:hover{color:#c3c6d4}
.blk pre{margin:0;padding:10px 12px;white-space:pre-wrap;word-break:break-word;font-size:.8rem;line-height:1.55;color:#b9bcc9;border-top:1px solid #2e2e3c;font-family:Consolas,"Cascadia Mono",monospace;max-height:420px;overflow-y:auto}
.blk-think summary{color:#cba6f7}
.blk-tool summary{color:#89b4fa}
.blk-result summary{color:#a6e3a1}
</style>
</head>
<body>
<div class="headwrap">
<h1>${escapeHtml(title)}</h1>
<div class="meta">${escapeHtml(s.cwd)} · 导出于 ${new Date().toLocaleString('zh-CN')}</div>
</div>
${rows}
</body>
</html>`
}

document.getElementById('ctx-export-html')?.addEventListener('click', async () => {
  const target = ctxTarget
  hideCtxMenu()
  if (target === null) return
  try {
    const page = await invoke<{ messages: MessageDto[]; totalCount?: number }>(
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

// ── 标签过滤（点击标签名切换过滤状态）────────────────────────────────────────

/** 标签过滤 bar：显示当前激活的标签 chip + AND/OR 切换 + 清除按钮 */
function renderTagFilterBar(): void {
  let bar = document.getElementById('tag-filter-bar')
  if (filterTags.size === 0) {
    if (bar !== null) bar.style.display = 'none'
    return
  }
  if (bar === null) {
    bar = document.createElement('div')
    bar.id = 'tag-filter-bar'
    // 插入到搜索框下方
    const search = document.getElementById('sidebar-search')
    if (search?.parentNode) search.parentNode.insertBefore(bar, search.nextSibling)
  }
  bar.style.display = ''
  bar.innerHTML = ''

  const modeBtn = document.createElement('button')
  modeBtn.className = 'tag-filter-mode'
  modeBtn.textContent = filterTagMode
  modeBtn.title = filterTagMode === 'OR' ? '点击切换为 AND（同时含所有标签）' : '点击切换为 OR（含任意标签）'
  modeBtn.addEventListener('click', () => {
    filterTagMode = filterTagMode === 'OR' ? 'AND' : 'OR'
    lastListSig = ''
    renderTagFilterBar()
    renderSessions(lastSessions)
  })
  bar.appendChild(modeBtn)

  for (const tag of filterTags) {
    const chip = document.createElement('span')
    chip.className = 'tag-filter-chip'
    chip.style.cssText = tagColor(tag)
    chip.textContent = tag
    const rm = document.createElement('span')
    rm.className = 'tag-filter-rm'
    rm.textContent = '×'
    rm.addEventListener('click', (e) => {
      e.stopPropagation()
      filterTags.delete(tag)
      lastListSig = ''
      renderTagFilterBar()
      renderSessions(lastSessions)
    })
    chip.appendChild(rm)
    bar.appendChild(chip)
  }

  const clearAll = document.createElement('button')
  clearAll.className = 'tag-filter-clear'
  clearAll.textContent = '清除'
  clearAll.addEventListener('click', () => {
    filterTags.clear()
    lastListSig = ''
    renderTagFilterBar()
    renderSessions(lastSessions)
  })
  bar.appendChild(clearAll)
}

// 事件委托：点击会话列表里的标签 span 切换过滤
sessionList.addEventListener('click', (e) => {
  const tag = (e.target as HTMLElement).closest<HTMLElement>('[data-tag]')
  if (tag === null) return
  e.stopPropagation()
  const name = tag.dataset['tag'] ?? ''
  if (name === '') return
  if (filterTags.has(name)) filterTags.delete(name)
  else filterTags.add(name)
  lastListSig = ''
  renderTagFilterBar()
  renderSessions(lastSessions)
})

// ── 搜索 + 一键清除 ───────────────────────────────────────────────────────

const searchClearBtn = document.getElementById('search-clear') as HTMLButtonElement | null

let searchTimer: ReturnType<typeof setTimeout> | null = null
searchInput.addEventListener('input', () => {
  if (searchClearBtn !== null) searchClearBtn.style.display = searchInput.value ? 'block' : 'none'
  if (searchTimer !== null) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    searchQuery = searchInput.value
    if (searchQuery.trim() !== '') {
      searchActive = true
      void searchFullText(searchQuery)
    } else {
      searchActive = false
      lastListSig = ''
      void loadSessions()
    }
  }, 300)
})

searchClearBtn?.addEventListener('click', () => {
  searchInput.value = ''
  if (searchClearBtn !== null) searchClearBtn.style.display = 'none'
  searchQuery = ''
  searchActive = false
  lastListSig = ''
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

// ── 调用树（独立模块 ui/src/call-tree.ts）──────────────────────────────────

/** 跳转定位时向前翻页的页大小（比常规 50 大，减少整份 JSONL 的重复解析）*/
const JUMP_PAGE_SIZE = 200

const callTree = calltreeArea === null
  ? null
  : createCallTree(calltreeArea, {
      getSessionId: () => selectedId,
      getLastModified: (sid: string) =>
        lastSessions.find((s) => s.sessionId === sid)?.lastModified ?? getViewState(sid).lastModified,
      jumpToMessage: (uuid: string) => { void jumpToMessage(uuid) },
    })

/** 目标消息不在已加载窗口时向前翻页，直到把它加载进来 */
async function ensureMessageLoaded(uuid: string): Promise<boolean> {
  const sid = selectedId
  if (sid === null) return false
  const st = vs()
  let guard = 0
  while (!st.messages.some((m) => m.uuid === uuid) && st.hasOlder && guard < 200) {
    const off = nextOlderOffset(st, JUMP_PAGE_SIZE)
    if (off === null) break
    guard++
    await loadMessages(sid, btoa(JSON.stringify({ offset: off })), true, JUMP_PAGE_SIZE)
    if (selectedId !== sid) return false
  }
  return st.messages.some((m) => m.uuid === uuid)
}

/** 找消息对应的 DOM；简洁模式下目标可能不渲染（纯工具结果 / 推理 / 非显著工具调用），就近取一条已渲染的 */
function findRenderedNear(uuid: string): HTMLElement | null {
  const st = vs()
  const idx = st.messages.findIndex((m) => m.uuid === uuid)
  if (idx === -1) return null
  for (let d = 0; d < st.messages.length; d++) {
    for (const i of [idx + d, idx - d]) {
      if (i < 0 || i >= st.messages.length) continue
      const found = msgArea.querySelector<HTMLElement>(`[data-uuid="${CSS.escape(st.messages[i]!.uuid)}"]`)
      if (found !== null) return found
    }
  }
  return null
}

/** 跳回消息视图并定位到指定消息（目标不在窗口时先向前翻页）*/
async function jumpToMessage(uuid: string): Promise<void> {
  if (selectedId === null) return
  const sid = selectedId
  switchRightPane('messages')
  await ensureMessageLoaded(uuid)
  if (selectedId !== sid) return
  const target = findRenderedNear(uuid)
  if (target === null) {
    showToast(t('calltree_jump_not_found'))
    return
  }
  target.scrollIntoView({ block: 'center', behavior: 'smooth' })
  stickToBottom = false   // 用户在定位某条消息，之后不再自动贴底
  target.classList.remove('msg-flash')
  void target.offsetWidth
  target.classList.add('msg-flash')
  const flashEl = target
  setTimeout(() => { flashEl.classList.remove('msg-flash') }, 2400)
}

function switchRightPane(pane: 'messages' | 'calltree'): void {
  viewTabMessages?.classList.toggle('active', pane === 'messages')
  viewTabCalltree?.classList.toggle('active', pane === 'calltree')
  msgArea.style.display = pane === 'messages' ? '' : 'none'
  if (calltreeArea !== null) calltreeArea.classList.toggle('visible', pane === 'calltree')
  if (pane === 'calltree') {
    callTree?.render()
    scrollBottomBtn.classList.remove('visible')   // 「回到底部」只属于消息视图
  } else updateScrollBottomBtn()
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
  // 从全文搜索结果点进来：定位到命中那条消息。
  // 双重校验会话 —— origSelectSession 可能因会话被抢切而提前返回，
  // 或两次点击互相覆盖了 pending；这时不能把 uuid 跳到当前（另一个）会话上
  const jump = pendingJump
  pendingJump = null
  if (jump !== null && jump.sessionId === s.sessionId && selectedId === s.sessionId) {
    await jumpToMessage(jump.uuid)
  }
}

window.addEventListener('DOMContentLoaded', () => {
  void invoke<{ ok: boolean; client: string; version: string }>('hello').then((info) => {
    if (info.ok) {
      statusConn.textContent = t('connected')
      statusConn.className = ''
    }
  })
  // 标签注册表：从 Rust 侧文件加载（dev/release origin 不同导致 localStorage 隔离），
  // 到位后重置列表签名并重渲染，让标签颜色按注册表展示
  void syncTagRegistryFromRust().then(() => {
    lastListSig = ''
    if (!searchActive && lastSessions.length > 0) renderSessions(lastSessions)
  })
  void loadSessions()

  // 手动刷新按钮（已移除 DOM；F5 快捷键与 3s 自动轮询仍保留）
  document.getElementById('refresh-btn')?.addEventListener('click', () => { void loadSessions() })

  // F5 快捷键刷新
  document.addEventListener('keydown', (e) => {
    if (matchHotkey('refresh', e)) { e.preventDefault(); void loadSessions() }
  })

  // 3 秒自动刷新会话列表（不打断当前选中状态）；搜索中 / 窗口隐藏（缩到托盘）时不跑
  setInterval(() => {
    if (searchActive || document.hidden) return
    void loadSessions()
  }, 3_000)

  // ── 侧栏拖拽调整宽度 ──────────────────────────────────────────────────────
  const sidebar = document.getElementById('sidebar')!
  const resizer = document.getElementById('sidebar-resizer')
  const SIDEBAR_WIDTH_KEY = 'clio-sidebar-width'
  const savedWidth = localStorage.getItem(SIDEBAR_WIDTH_KEY)
  if (savedWidth !== null) sidebar.style.width = savedWidth

  resizer?.addEventListener('mousedown', (e) => {
    e.preventDefault()
    resizer.classList.add('dragging')
    const startX = e.clientX
    const startW = sidebar.offsetWidth
    function onMove(ev: MouseEvent): void {
      const w = Math.max(200, Math.min(520, startW + ev.clientX - startX))
      sidebar.style.width = `${w}px`
    }
    function onUp(): void {
      resizer?.classList.remove('dragging')
      localStorage.setItem(SIDEBAR_WIDTH_KEY, sidebar.style.width)
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  })

  // ── 键盘导航增强 ─────────────────────────────────────────────────────────
  document.addEventListener('keydown', (e) => {
    // 当焦点在输入框时不响应列表导航
    if (document.activeElement instanceof HTMLInputElement ||
        document.activeElement instanceof HTMLTextAreaElement) return
    // 修饰键组合（Ctrl/Alt/Meta + 字母等）留给系统/浏览器处理；
    // 只拦截无修饰或仅 Ctrl 配合 Home/End
    if (e.altKey || e.metaKey) return

    const key = e.key

    // 方向键 / Home / End：只在焦点位于会话列表内部（或 body/null）时生效，
    // 否则会劫持 select 下拉、button 等原生键盘交互
    if (key === 'ArrowDown' || key === 'ArrowUp' ||
        (key === 'Home' && e.ctrlKey) || (key === 'End' && e.ctrlKey)) {
      const focusInList = sessionList.contains(document.activeElement) ||
        document.activeElement === document.body ||
        document.activeElement === null
      if (!focusInList) return

      const items = Array.from(sessionList.querySelectorAll<HTMLElement>('.session-item'))
      if (items.length === 0) return
      const curIdx = items.findIndex((el) => el.dataset['sid'] === selectedId)

      let target: HTMLElement | undefined
      if (key === 'ArrowDown') {
        target = curIdx < items.length - 1 ? items[curIdx + 1] : items[0]
      } else if (key === 'ArrowUp') {
        target = curIdx > 0 ? items[curIdx - 1] : items[items.length - 1]
      } else if (key === 'Home') {
        target = items[0]
      } else {
        target = items[items.length - 1]
      }
      e.preventDefault()
      target?.scrollIntoView({ block: 'nearest' })
      const sid = target?.dataset['sid']
      if (sid) {
        const s = lastSessions.find((x) => x.sessionId === sid)
        if (s) void selectSession(s)
      }
      return
    }

    // Backspace 关标签：只在焦点位于标签栏区域（或 body/null）时生效
    if (key === 'Backspace' && activeTabId !== null) {
      const tabBar = document.getElementById('tab-bar')
      const focusInTabBar = tabBar !== null &&
        (tabBar.contains(document.activeElement) ||
         document.activeElement === document.body ||
         document.activeElement === null)
      if (!focusInTabBar) return
      e.preventDefault()
      removeTab(activeTabId)
    }
  })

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
/** 右键目标标签的 sessionId（菜单项作用在它上，不是活动标签） */
let tabCtxTargetId: string | null = null

function showTabCtxMenu(e: MouseEvent, sessionId: string): void {
  const idx = openTabs.findIndex((t) => t.sessionId === sessionId)
  if (idx === -1) return
  tabCtxTargetId = sessionId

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
  if (tabCtxTargetId !== null) closeTabsAside(tabCtxTargetId, 'left')
  hideTabCtxMenu()
})
document.getElementById('tab-ctx-close-right')?.addEventListener('click', () => {
  if (tabCtxTargetId !== null) closeTabsAside(tabCtxTargetId, 'right')
  hideTabCtxMenu()
})
document.getElementById('tab-ctx-close-others')?.addEventListener('click', () => {
  if (tabCtxTargetId !== null) closeTabsAside(tabCtxTargetId, 'others')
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
      headerCwd.title = ''
      // 收尾：隐藏视图切换条、清空 meta 胶囊、重置调用树面板
      viewModeBar?.classList.remove('visible')
      const metaEl = document.getElementById('session-header-meta')
      if (metaEl !== null) metaEl.innerHTML = ''
      switchRightPane('messages')
    }
  }
  renderTabBar()
}

async function switchToTab(sessionId: string): Promise<void> {
  activeTabId = sessionId
  renderTabBar()
  try {
    const session = await invoke<SessionSummaryDto>('get_session', { sessionId })
    // 走包装层：原来直接调 origSelectSession 会跳过「切回消息视图」，
    // 停在调用树面板时消息区是 display:none，滚动赋值无效
    await selectSession(session)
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

/** 整段会话的命中（按会话顺序的 message uuid）—— 覆盖尚未加载的历史消息 */
let searchHits: string[] = []
let searchHitIdx = -1
let searchQueryText = ''
let searchDebounce: ReturnType<typeof setTimeout> | null = null
/** 后端命中数超过上限（只返回前 500 条） */
let searchTruncated = false
/** 上一轮搜索还在跑：只记下最新查询，等它结束再跑，避免并发多份全量解析 */
let searchInFlight = false
let searchQueued: string | null = null

function openSearchBar(): void {
  searchBar.style.display = 'flex'
  searchBarInput.focus()
  searchBarInput.select()
}

/** 拆掉高亮 span 还原 DOM —— 不整窗重渲染，保住滚动位置 */
function clearHighlights(): void {
  for (const span of Array.from(msgArea.querySelectorAll<HTMLElement>('span.search-highlight'))) {
    const parent = span.parentNode
    if (parent === null) continue
    parent.replaceChild(document.createTextNode(span.textContent ?? ''), span)
    parent.normalize()
  }
  for (const el of Array.from(msgArea.querySelectorAll<HTMLElement>('[data-hl="1"]'))) {
    delete el.dataset['hl']
  }
}

function closeSearchBar(): void {
  if (searchBar.style.display === 'none' || searchBar.style.display === '') return
  searchBar.style.display = 'none'
  // 取消防抖与排队中的查询：否则 180ms 后仍会跑一次搜索，把消息区滚走
  if (searchDebounce !== null) { clearTimeout(searchDebounce); searchDebounce = null }
  searchQueued = null
  clearHighlights()
  searchHits = []
  searchHitIdx = -1
  searchQueryText = ''
  searchTruncated = false
  searchBarCount.textContent = ''
}

/** 给已渲染的命中消息打高亮（每条消息只打一次，重复打会套出嵌套 span） */
function applyHighlightsToLoaded(): void {
  const q = searchQueryText.toLowerCase()
  if (q === '') return
  for (const uuid of searchHits) {
    const el = msgArea.querySelector<HTMLElement>(`[data-uuid="${CSS.escape(uuid)}"]`)
    if (el === null || el.dataset['hl'] === '1') continue
    walkAndHighlight(el, q)
    el.dataset['hl'] = '1'
  }
}

/** 会话内搜索入口：串行化，连续输入只跑最后一次（后端整段解析，不能并发堆积） */
async function runSessionSearch(query: string): Promise<void> {
  if (searchInFlight) {
    searchQueued = query
    return
  }
  searchInFlight = true
  try {
    await runSessionSearchOnce(query)
  } finally {
    searchInFlight = false
  }
  const next = searchQueued
  searchQueued = null
  if (next !== null && next !== query) void runSessionSearch(next)
}

/** 会话内搜索：后端按解析后的正文匹配整段会话，返回命中的 messageId */
async function runSessionSearchOnce(query: string): Promise<void> {
  const sid = selectedId
  clearHighlights()
  searchHits = []
  searchHitIdx = -1
  searchQueryText = query
  searchTruncated = false
  if (sid === null || query.trim() === '') {
    searchBarCount.textContent = ''
    return
  }
  try {
    const { hits, truncated } = await invoke<{
      hits: Array<{ messageId: string; snippet: string }>
      truncated?: boolean
    }>('search_session_messages', { sessionId: sid, query, limit: 500 })
    if (sid !== selectedId || query !== searchQueryText) return
    searchHits = hits.map((h) => h.messageId).filter((id) => id !== '')
    searchTruncated = truncated === true
  } catch {
    searchBarCount.textContent = t('search_failed')
    return
  }
  if (searchHits.length === 0) {
    searchBarCount.textContent = t('no_match')
    return
  }
  if (searchTruncated) showToast(t('search_truncated'))
  applyHighlightsToLoaded()
  await focusSearchHit(0)
}

/** 定位到第 index 个命中：不在已加载窗口时先向前翻页 */
async function focusSearchHit(index: number): Promise<void> {
  const n = searchHits.length
  if (n === 0) return
  const idx = ((index % n) + n) % n
  const uuid = searchHits[idx]!
  const sid = selectedId
  await ensureMessageLoaded(uuid)
  if (sid !== selectedId) return
  applyHighlightsToLoaded()
  const target = findRenderedNear(uuid)
  if (target === null) {
    showToast(t('calltree_jump_not_found'))
    return
  }
  for (const m of Array.from(msgArea.querySelectorAll<HTMLElement>('.search-highlight.active'))) {
    m.classList.remove('active')
  }
  const spans = Array.from(target.querySelectorAll<HTMLElement>('.search-highlight'))
  spans[0]?.classList.add('active')
  target.scrollIntoView({ block: 'center', behavior: 'smooth' })
  stickToBottom = false   // 用户在逐条看命中，之后不再自动贴底
  searchHitIdx = idx
  searchBarCount.textContent = `${String(idx + 1)}/${String(n)}${searchTruncated ? '+' : ''}`
  // 命中消息本身在简洁模式下不渲染（纯工具结果 / 推理 / 非显著工具调用）：
  // 明确告诉用户，而不是只把邻居滚过来、计数照常显示
  if (msgArea.querySelector<HTMLElement>(`[data-uuid="${CSS.escape(uuid)}"]`) === null) {
    showToast(t('search_hit_hidden'))
  }
}

function walkAndHighlight(el: Element, q: string): void {
  if (el.classList.contains('code-body')) return
  if (el.classList.contains('search-highlight')) return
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

searchBarInput.addEventListener('input', () => {
  if (searchDebounce !== null) clearTimeout(searchDebounce)
  const q = searchBarInput.value
  searchDebounce = setTimeout(() => { void runSessionSearch(q) }, 180)
})
searchBarInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault()
    if (searchHits.length === 0) return
    void focusSearchHit(e.shiftKey ? searchHitIdx - 1 : searchHitIdx + 1)
  } else if (e.key === 'Escape') { closeSearchBar() }
})
searchBarPrev.addEventListener('click', () => {
  if (searchHits.length > 0) void focusSearchHit(searchHitIdx - 1)
})
searchBarNext.addEventListener('click', () => {
  if (searchHits.length > 0) void focusSearchHit(searchHitIdx + 1)
})
searchBarClose.addEventListener('click', () => { closeSearchBar() })
document.addEventListener('keydown', (e) => {
  if (matchHotkey('find_in_session', e) && selectedId !== null) {
    e.preventDefault(); openSearchBar()
  }
})

// ── 菜单栏 / 会话头快捷入口 ────────────────────────────────────────────────
document.getElementById('mb-btn-find')?.addEventListener('click', () => {
  closeAllPopovers()
  if (selectedId !== null) { switchRightPane('messages'); openSearchBar() }
  else showToast(t('select_session'))
})
document.getElementById('mb-btn-cmd')?.addEventListener('click', () => {
  closeAllPopovers()
  void openCmdPalette()
})
document.getElementById('sh-btn-find')?.addEventListener('click', () => {
  if (selectedId !== null) { switchRightPane('messages'); openSearchBar() }
})
document.getElementById('sh-btn-cwd')?.addEventListener('click', () => {
  const cwd = headerCwd.title !== '' ? headerCwd.title : headerCwd.textContent ?? ''
  if (cwd === '') return
  void navigator.clipboard.writeText(cwd).then(() => { showToast(t('copied')) })
    .catch(() => { showToast(t('loading_failed'), 'error') })
})

// ── 全文搜索（侧栏，合并自 T3.2 全局搜索）────────────────────────────────────

/** 递增的搜索序号：慢查询响应回来时序号已落后则丢弃，防止旧结果覆盖新结果 */
let searchSeq = 0

/** 侧栏全文搜索：调用 search_messages，按 sessionId 分组，渲染匹配会话 */
async function searchFullText(query: string): Promise<void> {
  const q = query.trim()
  if (q === '') { searchActive = false; lastListSig = ''; void loadSessions(); return }
  searchActive = true
  const mySeq = ++searchSeq
  sessionList.innerHTML = `<li class="session-empty">${t('searching')}</li>`
  try {
    const { hits } = await invoke<{ hits: Array<{ messageId: string; sessionId: string; snippet: string }> }>(
      'search_messages', { query: q, limit: 50 }
    )
    if (mySeq !== searchSeq) return
    const snippetMap = new Map<string, SearchSnippet>()
    for (const h of hits) {
      if (!snippetMap.has(h.sessionId)) {
        snippetMap.set(h.sessionId, { snippet: h.snippet, messageId: h.messageId })
      }
    }
    if (snippetMap.size === 0) {
      sessionList.innerHTML = `<li class="session-empty">${t('no_match_msg')}</li>`
      sessionCount.textContent = '0'
      return
    }
    const sids = Array.from(snippetMap.keys())
    const results = await Promise.all(
      sids.map(async (sid) => {
        const cached = lastSessions.find((s) => s.sessionId === sid)
        if (cached !== undefined) return cached
        try {
          return await invoke<SessionSummaryDto>('get_session', { sessionId: sid })
        } catch { return null }
      })
    )
    if (mySeq !== searchSeq) return
    const sessions = results.filter((s): s is SessionSummaryDto => s !== null)
    renderSessions(sessions, snippetMap)
    sessionCount.textContent = String(sessions.length)
  } catch {
    if (mySeq !== searchSeq) return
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
  renderSessions: () => { if (!searchActive) renderSessions(lastSessions) },
  promptDialog: (label, current) => showInputDialog(label, current),
})
setViewMode(appSettings.viewMode)
