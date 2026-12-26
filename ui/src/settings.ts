// settings.ts — AppSettings 模型 + 应用外观 + 独立设置弹窗（每个分类各自弹窗）
// 无外部 renderer 模块依赖，只用 DOM / localStorage。

import { invoke } from '@tauri-apps/api/core'
import { t, applyI18n as _applyI18n, setLang, loadLang } from './i18n.ts'

export interface AppSettings {
  theme: 'dark' | 'light'
  viewMode: 'clean' | 'full'
  filterUserOnly: boolean
  filterArchived: boolean
  fontSize: number
  fontSans: 'inter' | 'segoe' | 'helvetica' | 'yahei' | 'pingfang' | 'system'
  fontMono: 'jetbrains' | 'cascadia' | 'fira' | 'consolas' | 'sourcecodepro' | 'courier'
  tagPalette: number[]
  lang: 'zh' | 'en'
}

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'dark',
  viewMode: 'clean',
  filterUserOnly: true,
  filterArchived: false,
  fontSize: 13,
  fontSans: 'inter',
  fontMono: 'jetbrains',
  tagPalette: [210, 155, 45, 320],
  lang: 'zh',
}

const FONT_SANS_MAP: Record<string, string> = {
  inter:    '"Inter", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", sans-serif',
  segoe:    '"Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", sans-serif, "Segoe UI Emoji"',
  helvetica:'"Helvetica Neue", Helvetica, Arial, "Microsoft YaHei UI", sans-serif',
  yahei:    '"Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Segoe UI", sans-serif, "Segoe UI Emoji"',
  pingfang: '"PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", sans-serif',
  system:   'system-ui, -apple-system, "Microsoft YaHei UI", "Microsoft YaHei", sans-serif',
}

const FONT_MONO_MAP: Record<string, string> = {
  jetbrains:    '"JetBrains Mono", "Cascadia Code", Consolas, "Courier New", "Microsoft YaHei UI", monospace',
  cascadia:     '"Cascadia Code", "Cascadia Mono", Consolas, "Courier New", "Microsoft YaHei UI", monospace',
  fira:         '"Fira Code", "Cascadia Code", Consolas, "Courier New", "Microsoft YaHei UI", monospace',
  consolas:     'Consolas, "Cascadia Code", "Courier New", "Microsoft YaHei UI", monospace',
  sourcecodepro:'"Source Code Pro", Consolas, "Courier New", "Microsoft YaHei UI", monospace',
  courier:      '"Courier New", Consolas, "Microsoft YaHei UI", monospace',
}

export function applyFonts(settings: AppSettings): void {
  const sans = FONT_SANS_MAP[settings.fontSans] ?? FONT_SANS_MAP['inter']!
  const mono = FONT_MONO_MAP[settings.fontMono] ?? FONT_MONO_MAP['jetbrains']!
  document.documentElement.style.setProperty('--font-sans', sans)
  document.documentElement.style.setProperty('--font-mono', mono)
}

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem('sesward-settings')
    const saved = raw !== null ? JSON.parse(raw) as Partial<AppSettings> : {}
    if (saved.theme === undefined) {
      const oldTheme = localStorage.getItem('sesward-theme')
      if (oldTheme === 'light' || oldTheme === 'dark') saved.theme = oldTheme
    }
    // 逐字段校验：localStorage 可能被手工改坏，任意值直接落回默认，
    // 避免 fontSize: "abc"、viewMode: "xxx" 之类驱动出怪状态
    if (saved.theme !== 'dark' && saved.theme !== 'light') delete saved.theme
    if (saved.viewMode !== 'clean' && saved.viewMode !== 'full') delete saved.viewMode
    if (typeof saved.fontSize !== 'number' || !Number.isFinite(saved.fontSize) ||
        saved.fontSize < 10 || saved.fontSize > 22) delete saved.fontSize
    if (typeof saved.filterUserOnly !== 'boolean') delete saved.filterUserOnly
    if (typeof saved.filterArchived !== 'boolean') delete saved.filterArchived
    if (typeof saved.lang !== 'string' || (saved.lang !== 'zh' && saved.lang !== 'en')) delete saved.lang
    if (saved.fontSans !== undefined && FONT_SANS_MAP[saved.fontSans] === undefined) delete saved.fontSans
    if (saved.fontMono !== undefined && FONT_MONO_MAP[saved.fontMono] === undefined) delete saved.fontMono
    if (!Array.isArray(saved.tagPalette) || saved.tagPalette.some((h) => typeof h !== 'number')) {
      delete saved.tagPalette
    }
    return { ...DEFAULT_SETTINGS, ...saved }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

export function saveSettings(s: AppSettings): void {
  localStorage.setItem('sesward-settings', JSON.stringify(s))
}

export let appSettings = loadSettings()

export function applyTheme(theme: string): void {
  if (theme === 'light') {
    document.documentElement.setAttribute('data-theme', 'light')
  } else {
    document.documentElement.removeAttribute('data-theme')
  }
}

export function applyFontSize(size: number): void {
  document.documentElement.style.setProperty('--base-font-size', `${String(size)}px`)
  document.body.classList.remove('font-small', 'font-large')
}

// ── 标签注册表（全局统一管理，每个标签显式指定颜色）──────────────────────────

export interface TagDef {
  name: string
  color: string   // hex "#rrggbb"
}

const TAG_REGISTRY_KEY = 'clio-tag-registry'

/** 新建标签时的默认颜色（按已有数量循环取用） */
export const TAG_DEFAULT_COLORS = [
  '#6366f1', '#4493f8', '#f59e0b', '#10b981',
  '#ef4444', '#8b5cf6', '#06b6d4', '#f97316',
]

let _tagRegistryCache: TagDef[] | null = null

export function loadTagRegistry(): TagDef[] {
  if (_tagRegistryCache !== null) return _tagRegistryCache
  // 同步回退：从 localStorage 读（dev 模式 / invoke 尚未完成时用）
  try {
    const raw = localStorage.getItem(TAG_REGISTRY_KEY)
    if (raw === null) { _tagRegistryCache = []; return [] }
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) { _tagRegistryCache = []; return [] }
    _tagRegistryCache = (parsed as Array<{ name?: unknown; color?: unknown }>)
      .filter((t): t is TagDef =>
        typeof t.name === 'string' && t.name !== '' &&
        typeof t.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(t.color))
    return _tagRegistryCache
  } catch { _tagRegistryCache = []; return [] }
}

export function saveTagRegistry(tags: TagDef[]): void {
  _tagRegistryCache = tags
  // 双写：localStorage 保证同步读取；invoke 持久化到 Rust 文件（跨 origin 共享）
  localStorage.setItem(TAG_REGISTRY_KEY, JSON.stringify(tags))
  void invoke('set_tag_registry', { tags })
    .catch((err: unknown) => { console.warn('[clio] set_tag_registry failed:', err) })
}

/** 校验单个标签条目（Rust / localStorage 两侧共用同一形状） */
function isTagDef(t: { name?: unknown; color?: unknown }): t is TagDef {
  return typeof t.name === 'string' && t.name !== '' &&
    typeof t.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(t.color)
}

/** 从 Rust 侧加载注册表（解决 dev/release 不同 origin 导致 localStorage 隔离的问题）*/
export async function syncTagRegistryFromRust(): Promise<void> {
  try {
    const remote = await invoke<unknown>('get_tag_registry')
    const rustTags = Array.isArray(remote)
      ? (remote as Array<{ name?: unknown; color?: unknown }>).filter(isTagDef)
      : []
    const local = loadTagRegistry()
    // 双向合并：Rust 文件与本地 localStorage 各自独有的标签都要保住——
    // 直接用一侧覆盖另一侧会静默丢标签
    const merged = [...rustTags]
    for (const lt of local) {
      if (!merged.some((rt) => rt.name === lt.name)) merged.push(lt)
    }
    const changed = merged.length !== rustTags.length
    _tagRegistryCache = merged
    localStorage.setItem(TAG_REGISTRY_KEY, JSON.stringify(merged))
    if (changed) {
      // 本地独有标签回写 Rust 文件，完成首次 release 启动的迁移
      void invoke('set_tag_registry', { tags: merged })
        .catch((err: unknown) => { console.warn('[clio] migrate tag registry failed:', err) })
    }
  } catch { /* 静默：dev 模式或 Rust 命令注册前均可能失败 */ }
}

/** 标签取样式：优先注册表里该标签的显式颜色；未注册的旧标签回退 hash 配色 */
export function tagColor(tag: string): string {
  const def = loadTagRegistry().find(t => t.name === tag)
  if (def !== undefined) {
    const c = def.color
    return `background:${c}1f;color:${c};border:1px solid ${c}55`
  }
  // 回退：老 sidecar 里已存在、但尚未在注册表中定义的标签
  let h = 0
  for (let i = 0; i < tag.length; i++) h = (h * 31 + tag.charCodeAt(i)) & 0xffff
  const palette = appSettings.tagPalette.length > 0 ? appSettings.tagPalette : DEFAULT_SETTINGS.tagPalette
  const hue = palette[h % palette.length]!
  return `background:color-mix(in srgb,hsl(${String(hue)},75%,55%) 16%,transparent);color:hsl(${String(hue)},75%,62%);border:1px solid color-mix(in srgb,hsl(${String(hue)},65%,55%) 32%,transparent)`
}

/** 标签徽章内联样式（与列表里 .session-tag 的显示效果一致）*/
function tagBadgeStyle(c: string): string {
  return `background:${c}1f;color:${c};border:1px solid ${c}55`
}

/** 标签管理面板：列出已定义标签（改名 / 换色 / 删除），由 sp-palette 弹窗承载 */
export function renderTagManager(onChanged: () => void): void {
  const container = document.getElementById('tag-manager-list')
  if (container === null) return
  container.innerHTML = ''
  const tags = loadTagRegistry()

  if (tags.length === 0) {
    const hint = document.createElement('div')
    hint.className = 'tm-empty'
    hint.textContent = t('tag_registry_empty')
    container.appendChild(hint)
    return
  }

  for (const tag of tags) {
    const row = document.createElement('div')
    row.className = 'tm-row'

    const colorInput = document.createElement('input')
    colorInput.type = 'color'
    colorInput.value = tag.color
    colorInput.className = 'tm-color-input'
    colorInput.title = t('tag_pick_color')
    colorInput.addEventListener('input', () => {
      const reg = loadTagRegistry()
      const idx = reg.findIndex(x => x.name === tag.name)
      if (idx !== -1) {
        reg[idx] = { name: reg[idx]!.name, color: colorInput.value }
        saveTagRegistry(reg)
        badge.style.cssText = tagBadgeStyle(colorInput.value)
        onChanged()
      }
    })

    // 徽章形式呈现（与会话列表里的标签外观一致），单击进入行内重命名
    const badge = document.createElement('span')
    badge.className = 'tm-tag-badge'
    badge.textContent = tag.name
    badge.style.cssText = tagBadgeStyle(tag.color)
    badge.title = t('tag_rename_hint')

    const nameInput = document.createElement('input')
    nameInput.type = 'text'
    nameInput.className = 'tm-name-edit'
    nameInput.value = tag.name
    nameInput.autocomplete = 'off'
    nameInput.spellcheck = false
    nameInput.style.display = 'none'

    function startRename(): void {
      badge.style.display = 'none'
      nameInput.style.display = ''
      nameInput.focus()
      nameInput.select()
    }
    function commitRename(): void {
      nameInput.style.display = 'none'
      badge.style.display = ''
      const newName = nameInput.value.trim()
      if (newName === '' || newName === tag.name) return
      const reg = loadTagRegistry()
      if (reg.some(x => x.name === newName)) return   // 重名：放弃修改
      const idx = reg.findIndex(x => x.name === tag.name)
      if (idx !== -1) {
        reg[idx] = { name: newName, color: reg[idx]!.color }
        saveTagRegistry(reg)
        onChanged()
        renderTagManager(onChanged)
      }
    }
    badge.addEventListener('click', startRename)
    nameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); commitRename() }
      if (e.key === 'Escape') { nameInput.style.display = 'none'; badge.style.display = '' }
    })
    nameInput.addEventListener('blur', () => { commitRename() })

    const delBtn = document.createElement('button')
    delBtn.className = 'tm-del'
    delBtn.type = 'button'
    delBtn.textContent = '×'
    delBtn.title = `${t('tag_del_prefix')}${tag.name}`
    delBtn.addEventListener('click', () => {
      saveTagRegistry(loadTagRegistry().filter(x => x.name !== tag.name))
      onChanged()
      renderTagManager(onChanged)
    })

    row.append(colorInput, badge, nameInput, delBtn)
    container.appendChild(row)
  }
}

/** 在注册表里新建标签；重名时返回 false */
export function addRegistryTag(name: string, color: string): boolean {
  const reg = loadTagRegistry()
  if (reg.some(t => t.name === name)) return false
  reg.push({ name, color })
  saveTagRegistry(reg)
  return true
}

// ── 快捷键系统 ────────────────────────────────────────────────────────────────

export interface HotkeyDef {
  id: string
  label: string
  defaultKey: string
}

export const DEFAULT_HOTKEYS: HotkeyDef[] = [
  { id: 'cmd_palette',     label: '命令面板',     defaultKey: 'Ctrl+K'           },
  { id: 'find_in_session', label: '会话内搜索',   defaultKey: 'Ctrl+F'           },
  { id: 'close_tab',       label: '关闭标签',     defaultKey: 'Ctrl+W'           },
  { id: 'refresh',         label: '刷新会话列表', defaultKey: 'F5'               },
  { id: 'settings',        label: '打开外观设置', defaultKey: 'Ctrl+,'           },
  { id: 'tab_prev',        label: '上一个标签',   defaultKey: 'Ctrl+Shift+ArrowLeft'  },
  { id: 'tab_next',        label: '下一个标签',   defaultKey: 'Ctrl+Shift+ArrowRight' },
]

/** 快捷键 id → i18n key（label 字段仅作后备） */
const HOTKEY_I18N: Record<string, string> = {
  cmd_palette: 'hk_cmd_palette',
  find_in_session: 'hk_find',
  close_tab: 'hk_close_tab',
  refresh: 'hk_refresh',
  settings: 'hk_settings',
  tab_prev: 'hk_tab_prev',
  tab_next: 'hk_tab_next',
}

// binds 缓存：避免每次 keydown 都读 localStorage + JSON.parse
let _bindsCache: Record<string, string> | null = null

function loadHotkeyBinds(): Record<string, string> {
  if (_bindsCache !== null) return _bindsCache
  try {
    const raw = localStorage.getItem('clio-hotkeys')
    _bindsCache = raw !== null ? (JSON.parse(raw) as Record<string, string>) : {}
  } catch { _bindsCache = {} }
  return _bindsCache
}

function saveHotkeyBinds(binds: Record<string, string>): void {
  _bindsCache = binds
  localStorage.setItem('clio-hotkeys', JSON.stringify(binds))
}

export function getHotkeyBind(id: string): string {
  const custom = loadHotkeyBinds()
  if (custom[id] !== undefined) return custom[id]!
  return DEFAULT_HOTKEYS.find(h => h.id === id)?.defaultKey ?? ''
}

function keyMatchesBind(e: KeyboardEvent, bind: string): boolean {
  if (!bind) return false
  const parts = bind.split('+')
  const key = parts[parts.length - 1] ?? ''
  const needCtrl  = parts.includes('Ctrl')
  const needShift = parts.includes('Shift')
  const needAlt   = parts.includes('Alt')
  const ctrl = e.ctrlKey || e.metaKey
  // Normalize arrow key variants: "Left" → "ArrowLeft", "ArrowLeft" → "ArrowLeft"
  const normalizeKey = (k: string): string =>
    ['Left', 'Right', 'Up', 'Down'].includes(k) ? `Arrow${k}` : k
  const targetKey = normalizeKey(key)
  const eventKey  = normalizeKey(e.key)
  return ctrl === needCtrl &&
    e.shiftKey === needShift &&
    e.altKey === needAlt &&
    (eventKey === targetKey ||
     eventKey.toLowerCase() === targetKey.toLowerCase() ||
     e.code === `Key${targetKey.toUpperCase()}` ||
     e.code === targetKey)
}

export function matchHotkey(id: string, e: KeyboardEvent): boolean {
  return keyMatchesBind(e, getHotkeyBind(id))
}

// ── 弹窗定位系统 ──────────────────────────────────────────────────────────────

function positionPopover(btn: HTMLElement, pop: HTMLElement): void {
  const r = btn.getBoundingClientRect()
  const popW = pop.offsetWidth || 260
  let left = r.left
  if (left + popW > window.innerWidth - 10) left = window.innerWidth - popW - 10
  if (left < 6) left = 6
  pop.style.left = `${String(Math.round(left))}px`
  pop.style.top = `${String(Math.round(r.bottom + 4))}px`
}

export function closeAllPopovers(): void {
  for (const p of Array.from(document.querySelectorAll<HTMLElement>('.settings-popover'))) {
    p.classList.remove('open')
    document.getElementById(p.id.replace(/^sp-/, 'sb-btn-'))?.classList.remove('open')
  }
}

function togglePopover(btnId: string, popId: string, onOpen?: () => void): void {
  const btn = document.getElementById(btnId)
  const pop = document.getElementById(popId)
  if (btn === null || pop === null) return
  const isOpen = pop.classList.contains('open')
  closeAllPopovers()
  if (!isOpen) {
    pop.classList.add('open')
    btn.classList.add('open')
    positionPopover(btn, pop)
    onOpen?.()
  }
}

// ── 设置面板内部状态 ──────────────────────────────────────────────────────────

let _paletteChangedCallback: (() => void) | null = null

function setActiveSettingsBtn(groupId: string, value: string): void {
  const group = document.getElementById(groupId)
  if (group === null) return
  for (const btn of Array.from(group.querySelectorAll<HTMLButtonElement>('button'))) {
    btn.classList.toggle('active', btn.dataset['val'] === value)
  }
}

function wireSettingsGroup(groupId: string, onChange: (val: string) => void): void {
  const group = document.getElementById(groupId)
  if (group === null) return
  for (const btn of Array.from(group.querySelectorAll<HTMLButtonElement>('button'))) {
    btn.addEventListener('click', () => {
      const val = btn.dataset['val'] ?? ''
      setActiveSettingsBtn(groupId, val)
      onChange(val)
    })
  }
}

function wireSettingsSelect(id: string, onChange: (val: string) => void): void {
  const sel = document.getElementById(id) as HTMLSelectElement | null
  if (sel === null) return
  sel.addEventListener('change', () => onChange(sel.value))
}

export function syncSettingsUI(): void {
  const themeEl = document.getElementById('settings-theme') as HTMLSelectElement | null
  if (themeEl !== null) themeEl.value = appSettings.theme
  const fontsizeEl = document.getElementById('settings-fontsize') as HTMLInputElement | null
  if (fontsizeEl !== null) {
    fontsizeEl.value = String(appSettings.fontSize)
    const valEl = document.getElementById('settings-fontsize-val')
    if (valEl !== null) valEl.textContent = `${String(appSettings.fontSize)}px`
  }
  const fontSansEl = document.getElementById('settings-font-sans') as HTMLSelectElement | null
  if (fontSansEl !== null) fontSansEl.value = appSettings.fontSans
  const fontMonoEl = document.getElementById('settings-font-mono') as HTMLSelectElement | null
  if (fontMonoEl !== null) fontMonoEl.value = appSettings.fontMono
  const langEl = document.getElementById('settings-lang') as HTMLSelectElement | null
  if (langEl !== null) langEl.value = appSettings.lang
  setActiveSettingsBtn('settings-viewmode', appSettings.viewMode)
  setActiveSettingsBtn('settings-filter', appSettings.filterUserOnly ? 'user' : 'all')
  setActiveSettingsBtn('settings-archived', appSettings.filterArchived ? 'on' : 'off')
  // 标签管理面板按需刷新（弹窗打开时才渲染，不在 syncSettingsUI 里执行）
}

async function refreshServerStatus(): Promise<void> {
  const connEl = document.getElementById('settings-server-conn')
  const verEl  = document.getElementById('settings-server-version')
  if (connEl === null) return
  try {
    const info = await invoke<{ ok: boolean; client: string; version: string }>('hello')
    if (info.ok) {
      connEl.textContent = '● 已连接'
      connEl.className = 'settings-value conn-ok'
      if (verEl !== null) verEl.textContent = `${info.client} ${info.version}`
    } else {
      connEl.textContent = '● 已连接（异常）'
      connEl.className = 'settings-value conn-err'
    }
  } catch {
    connEl.textContent = '● 未连接'
    connEl.className = 'settings-value conn-err'
    if (verEl !== null) { verEl.textContent = '—'; verEl.className = 'settings-value' }
  }
}

export async function refreshClaudeStatus(): Promise<void> {
  const pathEl = document.getElementById('settings-claude-path')
  const hintEl = document.getElementById('settings-claude-hint')
  if (pathEl === null) return
  try {
    const p = await invoke<string | null>('claude_get_path')
    if (p !== null && p !== '') {
      pathEl.textContent = p; pathEl.title = p
      pathEl.className = 'settings-value conn-ok'
      if (hintEl !== null) hintEl.style.display = 'none'
    } else {
      pathEl.textContent = '未找到 Claude Code'
      pathEl.className = 'settings-value conn-err'
      if (hintEl !== null) hintEl.style.display = 'block'
    }
  } catch {
    pathEl.textContent = '检测失败'
    pathEl.className = 'settings-value conn-err'
    if (hintEl !== null) hintEl.style.display = 'block'
  }
}

function initClaudePathSection(promptDialog: (label: string, current: string) => Promise<string | null>): void {
  document.getElementById('settings-claude-browse')?.addEventListener('click', () => {
    void promptDialog('手动指定 claude 可执行文件路径：', '').then((input) => {
      if (input === null) return
      const p = input.trim()
      if (p === '') return
      void invoke<{ ok: boolean; error?: string }>('claude_set_path', { path: p }).then((r) => {
        if (r.ok) { void refreshClaudeStatus() }
        else {
          const pathEl = document.getElementById('settings-claude-path')
          if (pathEl !== null) {
            pathEl.textContent = `✗ ${r.error ?? '设置失败'}`
            pathEl.className = 'settings-value conn-err'
          }
        }
      }).catch((e: unknown) => {
        const pathEl = document.getElementById('settings-claude-path')
        if (pathEl !== null) { pathEl.textContent = `✗ ${String(e)}`; pathEl.className = 'settings-value conn-err' }
      })
    })
  })
  document.getElementById('settings-claude-reprobe')?.addEventListener('click', () => { void refreshClaudeStatus() })
}

// ── 快捷键面板 ────────────────────────────────────────────────────────────────

export function initHotkeysPanel(): void {
  const list = document.getElementById('hotkeys-list')
  if (list === null) return
  const customBinds = loadHotkeyBinds()
  list.innerHTML = ''
  for (const hk of DEFAULT_HOTKEYS) {
    const row = document.createElement('div')
    row.className = 'hk-row'
    const action = document.createElement('span')
    action.className = 'hk-action'
    action.textContent = t(HOTKEY_I18N[hk.id] ?? hk.id)
    row.appendChild(action)
    const bindEl = document.createElement('div')
    bindEl.className = 'hk-bind'
    bindEl.textContent = customBinds[hk.id] ?? hk.defaultKey
    bindEl.title = t('hk_capture_prompt').replace('…', '') + ' (Esc 取消)'
    bindEl.addEventListener('click', () => {
      if (bindEl.classList.contains('capturing')) return
      bindEl.classList.add('capturing')
      bindEl.textContent = t('hk_capture_prompt')
      function onCapture(ev: KeyboardEvent): void {
        ev.preventDefault(); ev.stopPropagation()
        if (ev.key === 'Escape') {
          bindEl.classList.remove('capturing')
          bindEl.textContent = customBinds[hk.id] ?? hk.defaultKey
          document.removeEventListener('keydown', onCapture, true); return
        }
        if (['Control', 'Shift', 'Alt', 'Meta'].includes(ev.key)) return
        const parts: string[] = []
        if (ev.ctrlKey || ev.metaKey) parts.push('Ctrl')
        if (ev.shiftKey) parts.push('Shift')
        if (ev.altKey) parts.push('Alt')
        const key = ev.key.length === 1 ? ev.key.toUpperCase() : ev.key
        parts.push(key)
        const newBind = parts.join('+')
        const binds = loadHotkeyBinds()
        if (newBind === hk.defaultKey) { delete binds[hk.id] } else { binds[hk.id] = newBind }
        saveHotkeyBinds(binds)
        customBinds[hk.id] = newBind
        bindEl.textContent = newBind
        bindEl.classList.remove('capturing')
        document.removeEventListener('keydown', onCapture, true)
      }
      document.addEventListener('keydown', onCapture, true)
    })
    row.appendChild(bindEl)
    list.appendChild(row)
  }
  const footer = document.createElement('div')
  footer.className = 'hk-row'
  footer.style.cssText = 'border-top:1px solid var(--border);margin-top:4px;padding-top:8px'
  const resetBtn = document.createElement('button')
  resetBtn.className = 'settings-btn-small'
  resetBtn.textContent = t('hk_reset_default')
  resetBtn.style.marginLeft = 'auto'
  resetBtn.addEventListener('click', () => { saveHotkeyBinds({}); initHotkeysPanel() })
  footer.appendChild(resetBtn)
  list.appendChild(footer)
}

// ── 公开接口 ──────────────────────────────────────────────────────────────────

export interface SettingsCallbacks {
  onViewModeChange: (mode: 'clean' | 'full') => void
  onFilterUserOnlyChange: (val: boolean) => void
  loadSessions: () => void
  renderSessions: () => void
  promptDialog: (label: string, current: string) => Promise<string | null>
}

export function initSettingsPanel(cb: SettingsCallbacks): void {
  _paletteChangedCallback = cb.renderSessions

  // 外观
  wireSettingsSelect('settings-theme', (val) => {
    appSettings.theme = val as 'dark' | 'light'
    applyTheme(appSettings.theme); saveSettings(appSettings)
  })
  const fontsizeSlider = document.getElementById('settings-fontsize') as HTMLInputElement | null
  fontsizeSlider?.addEventListener('input', () => {
    const size = parseInt(fontsizeSlider.value, 10)
    appSettings.fontSize = size; applyFontSize(size)
    const valEl = document.getElementById('settings-fontsize-val')
    if (valEl !== null) valEl.textContent = `${String(size)}px`
    saveSettings(appSettings)
  })
  wireSettingsSelect('settings-font-sans', (val) => {
    appSettings.fontSans = val as AppSettings['fontSans']
    applyFonts(appSettings); saveSettings(appSettings)
  })
  wireSettingsSelect('settings-font-mono', (val) => {
    appSettings.fontMono = val as AppSettings['fontMono']
    applyFonts(appSettings); saveSettings(appSettings)
  })
  wireSettingsSelect('settings-lang', (val) => {
    appSettings.lang = val as 'zh' | 'en'
    saveSettings(appSettings)
    setLang(appSettings.lang)
    cb.renderSessions()
  })

  // 会话
  wireSettingsGroup('settings-viewmode', (val) => {
    appSettings.viewMode = val as 'clean' | 'full'
    cb.onViewModeChange(appSettings.viewMode); saveSettings(appSettings)
  })
  wireSettingsGroup('settings-filter', (val) => {
    appSettings.filterUserOnly = val === 'user'
    cb.onFilterUserOnlyChange(appSettings.filterUserOnly)
    cb.loadSessions(); saveSettings(appSettings)
  })
  wireSettingsGroup('settings-archived', (val) => {
    appSettings.filterArchived = val === 'on'
    saveSettings(appSettings); cb.loadSessions()
  })

  // 菜单栏各按钮
  document.getElementById('sb-btn-appearance')?.addEventListener('click', (e) => {
    e.stopPropagation(); syncSettingsUI()
    togglePopover('sb-btn-appearance', 'sp-appearance')
  })
  document.getElementById('sb-btn-session')?.addEventListener('click', (e) => {
    e.stopPropagation(); syncSettingsUI()
    togglePopover('sb-btn-session', 'sp-session')
  })
  document.getElementById('sb-btn-palette')?.addEventListener('click', (e) => {
    e.stopPropagation()
    togglePopover('sb-btn-palette', 'sp-palette', () => {
      renderTagManager(() => {
        if (_paletteChangedCallback !== null) _paletteChangedCallback()
      })
    })
  })

  // 新建标签表单
  const tmNameInput = document.getElementById('tm-new-name') as HTMLInputElement | null
  const tmColorInput = document.getElementById('tm-new-color') as HTMLInputElement | null
  const tmAddBtn = document.getElementById('tm-add-btn')
  const tmPreviewBadge = document.getElementById('tm-preview-badge') as HTMLElement | null

  // 实时预览徽章（输入名称/颜色时更新）
  function updatePreviewBadge(): void {
    if (tmPreviewBadge === null) return
    const name = tmNameInput?.value.trim() ?? ''
    if (name === '') {
      tmPreviewBadge.style.display = 'none'
      return
    }
    const color = tmColorInput?.value ?? TAG_DEFAULT_COLORS[0]!
    tmPreviewBadge.textContent = name
    tmPreviewBadge.style.cssText = tagBadgeStyle(color) + ';display:inline-block;margin-left:4px;pointer-events:none'
  }
  tmNameInput?.addEventListener('input', updatePreviewBadge)
  tmColorInput?.addEventListener('input', updatePreviewBadge)

  const doAddTag = (): void => {
    const name = tmNameInput?.value.trim() ?? ''
    if (name === '') return
    const reg = loadTagRegistry()
    const color = tmColorInput?.value ??
      TAG_DEFAULT_COLORS[reg.length % TAG_DEFAULT_COLORS.length]!
    if (!addRegistryTag(name, color)) return   // 重名：忽略
    if (tmNameInput !== null) tmNameInput.value = ''
    // 重置颜色到下一个默认色
    if (tmColorInput !== null) {
      tmColorInput.value = TAG_DEFAULT_COLORS[loadTagRegistry().length % TAG_DEFAULT_COLORS.length]!
    }
    if (tmPreviewBadge !== null) tmPreviewBadge.style.display = 'none'
    renderTagManager(() => {
      if (_paletteChangedCallback !== null) _paletteChangedCallback()
    })
    if (_paletteChangedCallback !== null) _paletteChangedCallback()
  }
  tmAddBtn?.addEventListener('click', doAddTag)
  tmNameInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); doAddTag() }
  })
  document.getElementById('sb-btn-service')?.addEventListener('click', (e) => {
    e.stopPropagation()
    togglePopover('sb-btn-service', 'sp-service', () => {
      void refreshServerStatus(); void refreshClaudeStatus()
    })
  })
  document.getElementById('sb-btn-hotkeys')?.addEventListener('click', (e) => {
    e.stopPropagation()
    togglePopover('sb-btn-hotkeys', 'sp-hotkeys', () => { initHotkeysPanel() })
  })

  // popover Esc 关闭
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAllPopovers()
  })

  // popover resize 重定位
  window.addEventListener('resize', () => {
    for (const p of Array.from(document.querySelectorAll<HTMLElement>('.settings-popover.open'))) {
      const btnId = p.id.replace(/^sp-/, 'sb-btn-')
      const btn = document.getElementById(btnId)
      if (btn !== null) positionPopover(btn, p)
    }
  })

  // 点击外部关闭弹窗
  document.addEventListener('click', (e) => {
    const target = e.target as Node
    const inPop = Array.from(document.querySelectorAll<HTMLElement>('.settings-popover'))
      .some(p => p.contains(target))
    const inMenubar = document.getElementById('menubar')?.contains(target) ?? false
    if (!inPop && !inMenubar) closeAllPopovers()
  })

  // Ctrl+, 打开外观面板
  document.addEventListener('keydown', (e) => {
    if (matchHotkey('settings', e)) {
      e.preventDefault(); syncSettingsUI()
      togglePopover('sb-btn-appearance', 'sp-appearance')
    }
  })

  // 状态栏点击 → 服务面板
  document.getElementById('status-conn')?.addEventListener('click', () => {
    togglePopover('sb-btn-service', 'sp-service', () => {
      void refreshServerStatus(); void refreshClaudeStatus()
    })
  })

  initClaudePathSection(cb.promptDialog)
  syncSettingsUI()
  // 语言初始化：设置里的 lang 优先于浏览器语言检测
  const storedLang = appSettings.lang === 'en' || appSettings.lang === 'zh'
    ? appSettings.lang
    : loadLang()
  appSettings.lang = storedLang
  setLang(storedLang)
  void refreshServerStatus()
  void refreshClaudeStatus()
}
