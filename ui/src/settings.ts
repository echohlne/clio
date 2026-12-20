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

/** 按标签名 hash 从用户配置的调色板取色 */
export function tagColor(tag: string): string {
  let h = 0
  for (let i = 0; i < tag.length; i++) h = (h * 31 + tag.charCodeAt(i)) & 0xffff
  const palette = appSettings.tagPalette.length > 0 ? appSettings.tagPalette : DEFAULT_SETTINGS.tagPalette
  const hue = palette[h % palette.length]!
  return `background:color-mix(in srgb,hsl(${String(hue)},75%,55%) 16%,transparent);color:hsl(${String(hue)},75%,62%);border:1px solid color-mix(in srgb,hsl(${String(hue)},65%,55%) 32%,transparent)`
}

export const PALETTE_PRESETS: Array<{ hue: number; name: string }> = [
  { hue:   5, name: '红'   },
  { hue:  45, name: '橙'   },
  { hue:  80, name: '黄'   },
  { hue: 115, name: '黄绿' },
  { hue: 155, name: '绿'   },
  { hue: 185, name: '青'   },
  { hue: 210, name: '蓝'   },
  { hue: 250, name: '靛蓝' },
  { hue: 285, name: '紫'   },
  { hue: 320, name: '粉'   },
]

export function renderPaletteSwatches(onPaletteChanged: () => void): void {
  const container = document.getElementById('settings-palette')
  if (container === null) return
  container.innerHTML = ''

  const addSwatch = (hue: number, label: string): void => {
    const btn = document.createElement('button')
    btn.className = 'palette-swatch'
    btn.type = 'button'
    btn.title = label
    btn.style.background = `hsl(${String(hue)},60%,45%)`
    if (appSettings.tagPalette.includes(hue)) btn.classList.add('active')
    btn.addEventListener('click', () => {
      if (appSettings.tagPalette.includes(hue)) {
        if (appSettings.tagPalette.length <= 1) return   // 至少保留一种颜色
        appSettings.tagPalette = appSettings.tagPalette.filter(h => h !== hue)
      } else {
        appSettings.tagPalette = [...appSettings.tagPalette, hue]
      }
      saveSettings(appSettings)
      onPaletteChanged()
      renderPaletteSwatches(onPaletteChanged)   // 重绘，保证激活态与调色板一致
    })
    container.appendChild(btn)
  }

  for (const preset of PALETTE_PRESETS) addSwatch(preset.hue, preset.name)

  // 旧版调色板里已下线的色相：仍显示为可取消的色块，避免「已选却看不到」
  const presetHues = new Set(PALETTE_PRESETS.map(p => p.hue))
  for (const hue of appSettings.tagPalette) {
    if (!presetHues.has(hue)) addSwatch(hue, `${String(hue)}°`)
  }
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
  if (_paletteChangedCallback !== null) renderPaletteSwatches(_paletteChangedCallback)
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
      if (_paletteChangedCallback !== null) renderPaletteSwatches(_paletteChangedCallback)
    })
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
