// settings.ts — AppSettings 模型 + 应用外观 + 设置面板 UI（T3.9）
// 无外部 renderer 模块依赖，只用 DOM / localStorage。

import { invoke } from '@tauri-apps/api/core'

export interface AppSettings {
  theme: 'dark' | 'light'
  viewMode: 'clean' | 'full'
  filterUserOnly: boolean
  filterArchived: boolean
  fontSize: number
  fontSans: 'inter' | 'segoe' | 'helvetica' | 'yahei' | 'pingfang' | 'system'
  fontMono: 'jetbrains' | 'cascadia' | 'fira' | 'consolas' | 'sourcecodepro' | 'courier'
  tagPalette: number[]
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

/** 按标签名 hash 从用户配置的调色板取色 — alpha 叠加，深色/浅色主题通用 */
export function tagColor(tag: string): string {
  let h = 0
  for (let i = 0; i < tag.length; i++) h = (h * 31 + tag.charCodeAt(i)) & 0xffff
  const palette = appSettings.tagPalette.length > 0 ? appSettings.tagPalette : DEFAULT_SETTINGS.tagPalette
  const hue = palette[h % palette.length]!
  return `background:color-mix(in srgb,hsl(${String(hue)},75%,55%) 16%,transparent);color:hsl(${String(hue)},75%,62%);border:1px solid color-mix(in srgb,hsl(${String(hue)},65%,55%) 32%,transparent)`
}

export const PALETTE_PRESETS: Array<{ hue: number; name: string }> = [
  { hue: 210, name: '蓝'   },
  { hue: 155, name: '绿'   },
  { hue:  45, name: '橙'   },
  { hue: 320, name: '粉'   },
  { hue: 270, name: '紫'   },
  { hue:  10, name: '红'   },
  { hue: 185, name: '青'   },
  { hue:  85, name: '黄绿' },
  { hue:  30, name: '琥珀' },
  { hue: 340, name: '玫红' },
]

/** 渲染色板选色器；onPaletteChanged 在用户点击色块后调用（通常用于刷新会话列表） */
export function renderPaletteSwatches(onPaletteChanged: () => void): void {
  const container = document.getElementById('settings-palette')
  if (container === null) return
  container.innerHTML = ''
  for (const preset of PALETTE_PRESETS) {
    const btn = document.createElement('button')
    btn.className = 'palette-swatch'
    btn.type = 'button'
    btn.title = preset.name
    btn.style.background = `hsl(${String(preset.hue)},60%,45%)`
    if (appSettings.tagPalette.includes(preset.hue)) btn.classList.add('active')
    btn.addEventListener('click', () => {
      const idx = appSettings.tagPalette.indexOf(preset.hue)
      if (idx >= 0) {
        if (appSettings.tagPalette.length <= 1) return
        appSettings.tagPalette = appSettings.tagPalette.filter(h => h !== preset.hue)
        btn.classList.remove('active')
      } else {
        appSettings.tagPalette = [...appSettings.tagPalette, preset.hue]
        btn.classList.add('active')
      }
      saveSettings(appSettings)
      onPaletteChanged()
    })
    container.appendChild(btn)
  }
}

// ── 设置面板内部状态 ───────────────────────────────────────────────────────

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
  setActiveSettingsBtn('settings-viewmode', appSettings.viewMode)
  setActiveSettingsBtn('settings-filter', appSettings.filterUserOnly ? 'user' : 'all')
  setActiveSettingsBtn('settings-archived', appSettings.filterArchived ? 'on' : 'off')
  if (_paletteChangedCallback !== null) renderPaletteSwatches(_paletteChangedCallback)
}

export function openSettings(): void {
  const bar = document.getElementById('settings-bar')
  if (bar === null) return
  bar.style.display = 'flex'
  syncSettingsUI()
  void refreshServerStatus()
  void refreshClaudeStatus()
}

export function closeSettings(): void {
  const bar = document.getElementById('settings-bar')
  if (bar === null) return
  bar.style.display = 'none'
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

// ── Claude Code 路径配置区块 ─────────────────────────────────────────────────

/** 刷新 Claude 路径显示（打开设置面板 / 手动重新检测时调用） */
export async function refreshClaudeStatus(): Promise<void> {
  const pathEl = document.getElementById('settings-claude-path')
  const hintEl = document.getElementById('settings-claude-hint')
  if (pathEl === null) return
  try {
    const p = await invoke<string | null>('claude_get_path')
    if (p !== null && p !== '') {
      pathEl.textContent = p
      pathEl.title = p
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
  const browseBtn = document.getElementById('settings-claude-browse')
  const reprobeBtn = document.getElementById('settings-claude-reprobe')

  browseBtn?.addEventListener('click', () => {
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
        if (pathEl !== null) {
          pathEl.textContent = `✗ ${String(e)}`
          pathEl.className = 'settings-value conn-err'
        }
      })
    })
  })

  reprobeBtn?.addEventListener('click', () => { void refreshClaudeStatus() })
}

export interface SettingsCallbacks {
  onViewModeChange: (mode: 'clean' | 'full') => void
  onFilterUserOnlyChange: (val: boolean) => void
  loadSessions: () => void
  renderSessions: () => void
  /** 弹出文本输入框（手动指定 claude 路径用） */
  promptDialog: (label: string, current: string) => Promise<string | null>
}

export function initSettingsPanel(cb: SettingsCallbacks): void {
  _paletteChangedCallback = cb.renderSessions

  wireSettingsSelect('settings-theme', (val) => {
    appSettings.theme = val as 'dark' | 'light'
    applyTheme(appSettings.theme)
    saveSettings(appSettings)
  })

  const fontsizeSlider = document.getElementById('settings-fontsize') as HTMLInputElement | null
  fontsizeSlider?.addEventListener('input', () => {
    const size = parseInt(fontsizeSlider.value, 10)
    appSettings.fontSize = size
    applyFontSize(size)
    const valEl = document.getElementById('settings-fontsize-val')
    if (valEl !== null) valEl.textContent = `${String(size)}px`
    saveSettings(appSettings)
  })

  wireSettingsSelect('settings-font-sans', (val) => {
    appSettings.fontSans = val as AppSettings['fontSans']
    applyFonts(appSettings)
    saveSettings(appSettings)
  })

  wireSettingsSelect('settings-font-mono', (val) => {
    appSettings.fontMono = val as AppSettings['fontMono']
    applyFonts(appSettings)
    saveSettings(appSettings)
  })

  wireSettingsGroup('settings-viewmode', (val) => {
    appSettings.viewMode = val as 'clean' | 'full'
    cb.onViewModeChange(appSettings.viewMode)
    saveSettings(appSettings)
  })

  wireSettingsGroup('settings-filter', (val) => {
    appSettings.filterUserOnly = val === 'user'
    cb.onFilterUserOnlyChange(appSettings.filterUserOnly)
    cb.loadSessions()
    saveSettings(appSettings)
  })

  wireSettingsGroup('settings-archived', (val) => {
    appSettings.filterArchived = val === 'on'
    saveSettings(appSettings)
    cb.loadSessions()
  })

  document.getElementById('settings-btn')?.addEventListener('click', (e) => {
    e.stopPropagation()
    const bar = document.getElementById('settings-bar')
    if (bar === null) return
    if (bar.style.display === 'flex') { closeSettings() } else { openSettings() }
  })
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === ',') { e.preventDefault(); openSettings() }
  })
  document.addEventListener('click', (e) => {
    const bar = document.getElementById('settings-bar')
    const btn = document.getElementById('settings-btn')
    if (bar === null || bar.style.display !== 'flex') return
    if (btn !== null && btn.contains(e.target as Node)) return
    if (bar.contains(e.target as Node)) return
    closeSettings()
  })
  document.getElementById('status-conn')?.addEventListener('click', () => { openSettings() })
  initClaudePathSection(cb.promptDialog)
}
