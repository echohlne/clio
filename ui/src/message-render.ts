// message-render.ts — 消息 DOM 渲染管线（markdown/hljs/DOMPurify + renderMessage）
// 只依赖 pure.ts（parseContentParts、classifyMessage）和 session-view.ts（ViewMessage 类型）。

import MarkdownIt from 'markdown-it'
import DOMPurify from 'dompurify'
import { formatMsgTimeShort as _fmtShort, parseContentParts, classifyMessage } from './pure.ts'
import type { ContentPart } from './pure.ts'
import type { ViewMessage } from './session-view.ts'
import hljs from 'highlight.js/lib/core'
import { t } from './i18n.ts'
import langTS from 'highlight.js/lib/languages/typescript'
import langJS from 'highlight.js/lib/languages/javascript'
import langPy from 'highlight.js/lib/languages/python'
import langBash from 'highlight.js/lib/languages/bash'
import langJSON from 'highlight.js/lib/languages/json'
import langXML from 'highlight.js/lib/languages/xml'
import langCSS from 'highlight.js/lib/languages/css'
import langCPP from 'highlight.js/lib/languages/cpp'
import langJava from 'highlight.js/lib/languages/java'
import langRust from 'highlight.js/lib/languages/rust'
import langGo from 'highlight.js/lib/languages/go'
import langSQL from 'highlight.js/lib/languages/sql'
import langYAML from 'highlight.js/lib/languages/yaml'

hljs.registerLanguage('typescript', langTS)
hljs.registerLanguage('javascript', langJS)
hljs.registerLanguage('python', langPy)
hljs.registerLanguage('bash', langBash)
hljs.registerLanguage('json', langJSON)
hljs.registerLanguage('xml', langXML)
hljs.registerLanguage('css', langCSS)
hljs.registerLanguage('cpp', langCPP)
hljs.registerLanguage('java', langJava)
hljs.registerLanguage('rust', langRust)
hljs.registerLanguage('go', langGo)
hljs.registerLanguage('sql', langSQL)
hljs.registerLanguage('yaml', langYAML)
hljs.registerAliases(['ts', 'tsx'], { languageName: 'typescript' })
hljs.registerAliases(['js', 'jsx'], { languageName: 'javascript' })
hljs.registerAliases(['sh', 'shell', 'zsh', 'ps1', 'powershell'], { languageName: 'bash' })
hljs.registerAliases(['html', 'htm', 'vue', 'svelte'], { languageName: 'xml' })
hljs.registerAliases(['yml'], { languageName: 'yaml' })
hljs.registerAliases(['rs'], { languageName: 'rust' })

// ── 时区（渲染进程启动时捕获，优先于每次格式化查询）────────────────────────
export const DISPLAY_TZ: string = Intl.DateTimeFormat().resolvedOptions().timeZone

// ── 视图模式（模块级状态，外部通过 setViewMode 写入）────────────────────────
let _viewMode: 'clean' | 'full' = 'clean'
export function setViewMode(mode: 'clean' | 'full'): void { _viewMode = mode }
export function getViewMode(): 'clean' | 'full' { return _viewMode }

// ── 日期分隔状态（模块级，外部通过 getter/setter 操作）──────────────────────
let _lastRenderedDateStr = ''
export function getLastRenderedDate(): string { return _lastRenderedDateStr }
export function setLastRenderedDate(s: string): void { _lastRenderedDateStr = s }
export function resetLastRenderedDate(): void { _lastRenderedDateStr = '' }

// ── Markdown 渲染管线（S8 安全基线：html:false + DOMPurify 白名单）────────

export const VIRTUAL_CHUNK = 80

function escapeHtmlRaw(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function highlightCode(code: string, lang: string): string {
  if (lang && hljs.getLanguage(lang)) {
    try { return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value } catch {}
  }
  if (lang) { try { return hljs.highlightAuto(code).value } catch {} }
  return escapeHtmlRaw(code)
}

const md = new MarkdownIt({ html: false, linkify: true, breaks: true, typographer: false })

md.renderer.rules['fence'] = (tokens, idx) => {
  const token = tokens[idx]!
  const info = (token.info || '').trim()
  const lang = info.split(/\s+/)[0] ?? ''
  const code = token.content.replace(/\n$/, '')
  const highlighted = highlightCode(code, lang)
  const langBadge = lang ? `<div class="code-lang">${escapeHtmlRaw(lang)}</div>` : ''
  return `<div class="code-block">${langBadge}<div class="code-body hljs">${highlighted}</div><button class="code-copy" type="button">${t('copy_btn')}</button></div>`
}

const PURIFY_CONFIG = {
  ALLOWED_TAGS: [
    'p', 'br', 'hr', 'strong', 'em', 'b', 'i', 'u', 's', 'del', 'ins', 'mark', 'sub', 'sup',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'ul', 'ol', 'li', 'blockquote',
    'code', 'pre', 'kbd', 'samp',
    'table', 'thead', 'tbody', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
    'a', 'img',
    'div', 'span', 'button', 'input',
  ],
  // 不放行 id：会话内容可借此注入任意 id 做 DOM clobbering，
  // 而前端大量依赖 document.getElementById（N-20）；class 仅为样式钩子，保留
  ALLOWED_ATTR: ['href', 'target', 'rel', 'class', 'type', 'data-lang', 'src', 'alt', 'title', 'colspan', 'rowspan', 'align'],
}

// ── 格式化工具 ────────────────────────────────────────────────────────────────

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

export function formatMsgTimeShort(ms: number): string {
  return _fmtShort(ms, DISPLAY_TZ)
}

// ── 消息内容渲染 ──────────────────────────────────────────────────────────────

export function renderBodyInto(container: HTMLElement, content: string): void {
  const rawHtml = md.render(content)
  const clean = DOMPurify.sanitize(rawHtml, PURIFY_CONFIG)
  const wrapper = document.createElement('div')
  wrapper.className = 'md-body'
  wrapper.innerHTML = clean
  for (const btn of Array.from(wrapper.querySelectorAll<HTMLButtonElement>('.code-copy'))) {
    const block = btn.closest('.code-block')
    const codeEl = block?.querySelector('.code-body')
    if (codeEl == null) continue
    const codeText = codeEl.textContent ?? ''
    btn.addEventListener('click', () => {
      void navigator.clipboard.writeText(codeText).then(() => {
        btn.textContent = t('copied')
        btn.classList.add('copied')
        setTimeout(() => { btn.textContent = t('copy_btn'); btn.classList.remove('copied') }, 1500)
      })
    })
  }
  for (const a of Array.from(wrapper.querySelectorAll<HTMLAnchorElement>('a[href]'))) {
    a.setAttribute('target', '_blank')
    a.setAttribute('rel', 'noopener noreferrer')
  }
  container.appendChild(wrapper)
}

export function renderDetailBlock(label: string, body: string, colorVar: string): HTMLElement {
  const wrap = document.createElement('div')
  wrap.className = 'detail-block-wrap'
  wrap.style.borderLeftColor = colorVar
  const header = document.createElement('button')
  header.className = 'detail-block-header'
  header.textContent = `▶ ${label}`
  const content = document.createElement('div')
  content.className = 'detail-block-content'
  content.textContent = body
  header.addEventListener('click', () => {
    if (content.style.display === 'none' || content.style.display === '') {
      content.style.display = 'block'; header.textContent = `▼ ${label}`
    } else {
      content.style.display = 'none'; header.textContent = `▶ ${label}`
    }
  })
  wrap.appendChild(header)
  wrap.appendChild(content)
  return wrap
}

export function buildDiffBlock(toolName: string, input: Record<string, unknown>): HTMLElement {
  const el = document.createElement('div')
  el.className = 'tool-diff'
  if (toolName === 'Write') {
    const preview = document.createElement('div')
    preview.className = 'diff-write-preview'
    const content = String(input['content'] ?? '')
    const lines = content.split('\n').slice(0, 40)
    lines.forEach((line, i) => {
      const row = document.createElement('div')
      row.className = 'diff-line diff-add'
      const num = document.createElement('span')
      num.className = 'diff-line-num'
      num.textContent = String(i + 1)
      row.appendChild(num)
      const text = document.createElement('span')
      text.textContent = line
      row.appendChild(text)
      el.appendChild(row)
    })
    if (content.split('\n').length > 40) {
      const more = document.createElement('div')
      more.className = 'diff-hunk'
      more.textContent = `… 共 ${content.split('\n').length} 行`
      el.appendChild(more)
    }
    el.appendChild(preview)
    return el
  }
  const oldStr = String(input['old_string'] ?? '')
  const newStr = String(input['new_string'] ?? '')
  const oldLines = oldStr ? oldStr.split('\n') : []
  const newLines = newStr ? newStr.split('\n') : []
  if (oldLines.length > 0) {
    const hunk = document.createElement('div')
    hunk.className = 'diff-hunk'
    hunk.textContent = `@@ -${oldLines.length} 行 → +${newLines.length} 行 @@`
    el.appendChild(hunk)
  }
  oldLines.forEach((line) => {
    const row = document.createElement('div')
    row.className = 'diff-line diff-remove'
    const marker = document.createElement('span')
    marker.className = 'diff-line-num'
    marker.textContent = '−'
    row.appendChild(marker)
    const text = document.createElement('span')
    text.textContent = line
    row.appendChild(text)
    el.appendChild(row)
  })
  newLines.forEach((line) => {
    const row = document.createElement('div')
    row.className = 'diff-line diff-add'
    const marker = document.createElement('span')
    marker.className = 'diff-line-num'
    marker.textContent = '+'
    row.appendChild(marker)
    const text = document.createElement('span')
    text.textContent = line
    row.appendChild(text)
    el.appendChild(row)
  })
  return el
}

/** 导出用：把消息拆成「有结构化数据支撑」的片段（伪造标记会被丢弃） */
export function exportParts(m: ViewMessage): ContentPart[] {
  const parts = parseContentParts(m.content)
  const realTools = m.toolCalls?.length ?? 0
  const realResults = m.toolResults?.length ?? 0
  let toolSeen = 0
  let resultSeen = 0
  const kept: ContentPart[] = []
  for (const p of parts) {
    if (p.kind === 'tool') {
      if (toolSeen++ >= realTools) continue
    } else if (p.kind === 'result') {
      if (resultSeen++ >= realResults) continue
    }
    kept.push(p)
  }
  return kept
}

/** 导出用：markdown → 已净化 HTML */
export function renderMarkdownHtml(content: string): string {
  return DOMPurify.sanitize(md.render(content), PURIFY_CONFIG)
}

/** 按视图模式渲染内容到容器 */
export function renderBodyWithMode(container: HTMLElement, m: ViewMessage, mode: 'clean' | 'full'): void {
  const parts = parseContentParts(m.content)
  // 只渲染有结构化数据支撑的块：正文里伪造的 ⟪tool:…⟫ / ⟪result⟫ 标记直接丢弃，
  // 否则会话文本可以把自己伪装成工具调用、在简洁模式下被隐藏
  const realTools = m.toolCalls?.length ?? 0
  const realResults = m.toolResults?.length ?? 0
  let toolSeen = 0
  let resultSeen = 0
  for (const part of parts) {
    if (part.kind === 'text') {
      renderBodyInto(container, part.text)
      continue
    }
    if (part.kind === 'think') {
      if (mode === 'full') {
        container.appendChild(renderDetailBlock(`💭 ${t('msg_role_assistant')}`, part.text, '#cba6f7'))
      }
      continue
    }
    if (part.kind === 'result') {
      if (resultSeen++ >= realResults) continue
      if (mode === 'full') {
        container.appendChild(renderDetailBlock(`📋 ${t('calltree_tool_result')}`, part.text, '#a6e3a1'))
      }
      continue
    }
    // tool
    if (toolSeen++ >= realTools) continue
    if (mode === 'full') {
      container.appendChild(renderDetailBlock(`🔧 工具调用: ${part.toolName ?? 'tool'}`, part.text, '#89b4fa'))
      continue
    }
    {
      const name = part.toolName ?? 'tool'
      const skip = new Set([
        'Bash', 'Read', 'Glob', 'Grep', 'ListAgents', 'ToolSearch', 'AskUserQuestion',
        'TaskCreate', 'TaskUpdate', 'TaskStop', 'SendMessage', 'Workflow', 'Skill',
      ])
      if (!skip.has(name)) {
          let detail = ''
          let diffSummary = ''
          let parsed: Record<string, unknown> | null = null
          try {
            parsed = JSON.parse(part.text) as Record<string, unknown>
            const fp = (parsed['file_path'] ?? parsed['notebook_path'] ?? parsed['description'] ?? '') as string
            if (fp) {
              const segments = fp.replace(/\\/g, '/').split('/').filter(Boolean)
              detail = segments.length > 2 ? segments.slice(-2).join('/') : fp
            }
            if ((name === 'Edit' || name === 'Write' || name === 'NotebookEdit') && parsed['new_string'] != null) {
              const newS = String(parsed['new_string'] ?? '')
              const oldS = String(parsed['old_string'] ?? '')
              diffSummary = ` +${newS.split('\n').length} -${oldS ? oldS.split('\n').length : 0}`
            }
          } catch { /* text isn't valid JSON */ }
          const badge = document.createElement('div')
          badge.className = 'tool-badge'
          const isEditable = (name === 'Edit' || name === 'Write') && parsed !== null
          // 文件路径：可点击复制完整路径（badge 展示的是截短形式）
          const fullPath = (() => {
            try {
              const p = JSON.parse(part.text) as Record<string, unknown>
              return String(p['file_path'] ?? p['notebook_path'] ?? '') || ''
            } catch { return '' }
          })()
          if (isEditable) {
            badge.classList.add('expandable')
            const icon = document.createElement('span')
            icon.className = 'tool-badge-expand-icon'
            icon.textContent = '▶'
            badge.appendChild(icon)
            const label = document.createElement('span')
            label.textContent = detail ? ` ${name} · ${detail}${diffSummary}` : ` ${name}${diffSummary}`
            badge.appendChild(label)
            const diffEl = buildDiffBlock(name, parsed!)
            diffEl.style.display = 'none'
            // 可编辑工具（Edit/Write）：徽标只负责展开/收起 diff。
            // 复制路径挪到徽标内的独立小图标上——同一元素挂两个 click 监听
            // 会导致一次点击既复制又展开，反馈叠在一起
            badge.addEventListener('click', () => {
              const isOpen = badge.classList.toggle('open')
              icon.textContent = isOpen ? '▼' : '▶'
              diffEl.style.display = isOpen ? 'block' : 'none'
            })
            if (fullPath !== '') {
              badge.classList.add('has-path')
              badge.title = `${fullPath}\n点击复制路径`
              const copyBtn = document.createElement('span')
              copyBtn.className = 'tool-badge-copy-btn'
              copyBtn.textContent = '⧉'
              copyBtn.title = '复制完整路径'
              copyBtn.addEventListener('click', (ev) => {
                ev.stopPropagation()
                void navigator.clipboard.writeText(fullPath).then(() => {
                  badge.classList.add('path-copied')
                  const prev = badge.dataset['pathFlash']
                  if (prev !== undefined) clearTimeout(Number(prev))
                  badge.dataset['pathFlash'] = String(setTimeout(() => {
                    badge.classList.remove('path-copied')
                  }, 1200))
                })
              })
              badge.appendChild(copyBtn)
            }
            container.appendChild(badge)
            container.appendChild(diffEl)
          } else {
            if (fullPath !== '') {
              badge.classList.add('has-path')
              badge.title = `${fullPath}\n点击复制路径`
              badge.addEventListener('click', () => {
                void navigator.clipboard.writeText(fullPath).then(() => {
                  const prev = badge.dataset['pathFlash']
                  badge.classList.add('path-copied')
                  if (prev !== undefined) clearTimeout(Number(prev))
                  badge.dataset['pathFlash'] = String(setTimeout(() => {
                    badge.classList.remove('path-copied')
                  }, 1200))
                })
              })
            }
            badge.textContent = detail ? `${name} · ${detail}${diffSummary}` : name
            container.appendChild(badge)
          }
        }
      }
  }
  if (mode === 'clean' && container.childNodes.length === 0) {
    const placeholder = document.createElement('div')
    placeholder.className = 'msg-tool-placeholder'
    placeholder.textContent = t('tool_call_placeholder')
    container.appendChild(placeholder)
  }
}

function msgColor(type: string): string {
  if (type === 'user') return 'user'
  if (type === 'assistant') return 'assistant'
  return 'system'
}

const ICON_COPY = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><rect x="5.4" y="5.4" width="8.1" height="8.1" rx="1.5" stroke="currentColor" stroke-width="1.4"/><path d="M10.6 5.2V3.9a1.4 1.4 0 0 0-1.4-1.4H3.9A1.4 1.4 0 0 0 2.5 3.9v5.3a1.4 1.4 0 0 0 1.4 1.4h1.3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>'
const ICON_CHECK = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M3 8.6l3.2 3.2L13 4.8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>'

/** 折叠后显示的一行摘要：优先正文，其次工具名；去掉常见 Markdown 记号 */
function plainPreview(raw: string): string {
  const parts = parseContentParts(raw)
  const text = parts.filter((p) => p.kind === 'text').map((p) => p.text).join(' ')
  const base = text.trim() !== '' ? text : parts.map((p) => p.toolName ?? '').filter(Boolean).join(' ')
  return base
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[`*_~>#]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140)
}

/** 渲染单条消息 DOM */
export function renderMessage(m: ViewMessage): HTMLElement | null {
  const rawContent = typeof m.content === 'string' ? m.content : ''
  const cls = classifyMessage(m)
  if (cls.kind === 'SysInjected') {
    const div = document.createElement('div')
    div.className = 'msg system injected'
    div.dataset['uuid'] = m.uuid
    const details = document.createElement('details')
    const summary = document.createElement('summary')
    summary.className = 'injected-summary'
    summary.textContent = t('injected_context_label')
    details.appendChild(summary)
    const pre = document.createElement('pre')
    pre.className = 'injected-content'
    pre.textContent = rawContent.slice(0, 2000) + (rawContent.length > 2000 ? '\n…（已截断）' : '')
    details.appendChild(pre)
    div.appendChild(details)
    return div
  }
  if (_viewMode === 'clean') {
    if (cls.kind === 'ToolResult') return null
    if (cls.kind === 'Thinking') return null
    if (cls.kind === 'ToolCall' && !cls.hasSignificantTool) return null
  }
  const div = document.createElement('div')
  div.className = `msg ${msgColor(m.type)}`
  div.dataset['uuid'] = m.uuid

  // ── 头像 ──
  const avatar = document.createElement('div')
  avatar.className = 'msg-avatar'
  avatar.textContent = m.type === 'user' ? 'U' : m.type === 'assistant' ? 'AI' : '·'
  div.appendChild(avatar)

  // ── 主体区（header + 可折叠内容）──
  const bodyWrap = document.createElement('div')
  bodyWrap.className = 'msg-body-wrap'

  // header 行：角色 + 时间 + 折叠按钮
  const header = document.createElement('div')
  header.className = 'msg-header'
  const roleLabel = m.type === 'user' ? t('msg_role_user') : m.type === 'assistant' ? t('msg_role_assistant') : t('msg_role_system')
  const roleSpan = document.createElement('span')
  roleSpan.className = 'msg-role'
  roleSpan.textContent = roleLabel
  header.appendChild(roleSpan)

  if (m.timestamp > 0) {
    const tsSpan = document.createElement('span')
    tsSpan.className = 'msg-ts'
    tsSpan.textContent = formatMsgTimeShort(m.timestamp)
    header.appendChild(tsSpan)
  }

  // 折叠按钮（右侧）
  const collapseBtn = document.createElement('button')
  collapseBtn.className = 'msg-collapse-btn'
  collapseBtn.type = 'button'
  collapseBtn.title = '折叠/展开消息 (单击)'
  collapseBtn.textContent = '▾'

  bodyWrap.appendChild(header)

  // 可折叠内容区
  const contentDiv = document.createElement('div')
  contentDiv.className = 'msg-content'
  renderBodyWithMode(contentDiv, m, _viewMode)
  bodyWrap.appendChild(contentDiv)

  // 折叠后的一行摘要
  const preview = document.createElement('div')
  preview.className = 'msg-preview'
  bodyWrap.appendChild(preview)

  // header 右侧操作区：复制 + 折叠（悬停显示）
  const actions = document.createElement('div')
  actions.className = 'msg-actions'
  const copyBtn = document.createElement('button')
  copyBtn.className = 'msg-action-btn'
  copyBtn.type = 'button'
  copyBtn.title = t('copy_message')
  copyBtn.innerHTML = ICON_COPY
  copyBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    const text = (contentDiv.textContent ?? '').trim()
    if (text === '') return
    void navigator.clipboard.writeText(text).then(() => {
      copyBtn.classList.add('copied')
      copyBtn.innerHTML = ICON_CHECK
      setTimeout(() => { copyBtn.classList.remove('copied'); copyBtn.innerHTML = ICON_COPY }, 1200)
    })
  })
  actions.append(copyBtn, collapseBtn)
  header.appendChild(actions)

  // 折叠交互
  collapseBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    const collapsed = div.classList.toggle('msg-collapsed')
    if (collapsed && preview.textContent === '') preview.textContent = plainPreview(m.content)
    collapseBtn.textContent = collapsed ? '▸' : '▾'
    collapseBtn.title = collapsed ? '展开消息' : '折叠消息'
  })

  div.appendChild(bodyWrap)
  return div
}

/** 若日期与上一条不同，返回 .date-sep 元素；否则 null */
export function renderDateSeparatorIfNeeded(ts: number): HTMLElement | null {
  if (ts <= 0) return null
  const d = new Date(ts)
  const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  if (dateStr === _lastRenderedDateStr) return null
  _lastRenderedDateStr = dateStr
  const sep = document.createElement('div')
  sep.className = 'date-sep'
  const today = new Date()
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  sep.textContent = dateStr === todayStr ? '今天' : dateStr
  return sep
}

/** 带日期分隔的消息追加 */
export function appendMsg(target: DocumentFragment | HTMLElement, m: ViewMessage): void {
  const sep = renderDateSeparatorIfNeeded(m.timestamp)
  if (sep !== null) target.appendChild(sep)
  const el = renderMessage(m)
  if (el !== null) target.appendChild(el)
}
