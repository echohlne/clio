// pure.ts — renderer 层纯函数（无 DOM / window / Electron 依赖）
// 可在 Node 环境下直接 import，供 app.ts 和测试文件共用。

export interface ContentPart {
  kind: 'text' | 'think' | 'tool' | 'result'
  text: string
  toolName?: string   // 仅 kind==='tool' 时有值
}

export function relativeTime(ms: number): string {
  const diff = Date.now() - ms
  const m = Math.floor(diff / 60_000)
  const h = Math.floor(diff / 3_600_000)
  const d = Math.floor(diff / 86_400_000)
  if (d > 0) return `${String(d)}天前`
  if (h > 0) return `${String(h)}小时前`
  if (m > 0) return `${String(m)}分钟前`
  return '刚刚'
}

export function formatMsgTimeShort(ms: number, tz: string): string {
  const d = new Date(ms)
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false, timeZone: tz,
  }).format(d).replace(/\//g, '-')
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 把带标记的原始 content 拆成有序的片段数组 */
export function parseContentParts(raw: string): ContentPart[] {
  const parts: ContentPart[] = []
  // 三种块各自要求配对的闭合标签：⟪tool:X⟫ 必须由 ⟪/tool⟫ 收尾。
  // 旧正则用 ⟪\/(think|tool|result)⟫ 通配，会被载荷里出现的 ⟪/result⟫ 之类截断。
  const tagRe = /⟪think⟫([\s\S]*?)⟪\/think⟫|⟪tool:([^⟫]+)⟫([\s\S]*?)⟪\/tool⟫|⟪result⟫([\s\S]*?)⟪\/result⟫/g
  let last = 0
  let match: RegExpExecArray | null

  while ((match = tagRe.exec(raw)) !== null) {
    if (match.index > last) {
      const text = raw.slice(last, match.index).trim()
      if (text) parts.push({ kind: 'text', text })
    }
    if (match[1] !== undefined) {
      parts.push({ kind: 'think', text: match[1].trim() })
    } else if (match[2] !== undefined) {
      parts.push({ kind: 'tool', text: (match[3] ?? '').trim(), toolName: match[2] })
    } else {
      parts.push({ kind: 'result', text: (match[4] ?? '').trim() })
    }
    last = tagRe.lastIndex
  }

  if (last < raw.length) {
    const text = raw.slice(last).trim()
    if (text) parts.push({ kind: 'text', text })
  }

  if (parts.length === 0) {
    parts.push({ kind: 'text', text: raw })
  }
  return parts
}

/** cwd 短路径：保留根前缀（盘符 or /），只取最后两段 */
export function cwdShort(cwd: string): string {
  const cwdNorm = cwd.replace(/\\/g, '/')
  const sep = cwdNorm.indexOf('/')
  const prefix = sep > 0 ? cwdNorm.slice(0, sep + 1) : sep === 0 ? '/' : ''
  const rest = sep >= 0 ? cwdNorm.slice(sep + 1) : cwdNorm
  const restParts = rest.split('/').filter(Boolean)
  return restParts.length > 2 ? prefix + restParts.slice(-2).join('/') : cwdNorm
}

// ── Message classification ────────────────────────────────────────────────

export type MessageKind = 'UserInput' | 'ToolResult' | 'SysInjected' | 'AssistantText' | 'ToolCall' | 'Thinking'

export interface ClassifiedMessage {
  kind: MessageKind
  /** Tool names present (ToolCall only) */
  toolNames?: string[]
  /** Whether any tool is "significant": Write/Edit/MultiEdit/NotebookEdit/Agent/Workflow/Skill */
  hasSignificantTool?: boolean
}

const SYS_INJECT_MARKERS = [
  '--- CONTEXT ENTRY BEGIN ---',
  '<system-reminder>',
  '--- USER MESSAGE BEGIN ---',
  '<task-notification>',
  '<local-command-caveat>',
  '<local-command-stdout>',
  '<command-name>',
] as const

const SIGNIFICANT_TOOLS = new Set([
  'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Agent', 'Workflow', 'Skill',
])

/**
 * Classify a message by display intent rather than raw SDK fields.
 *
 * UserInput   → type=user, plain typed text
 * ToolResult  → type=user, entirely tool_result blocks (no visible text)
 * SysInjected → type=user|system, contains system context markers
 * AssistantText → type=assistant, has at least one visible text block
 * ToolCall    → type=assistant, only tool/think blocks, no text
 */
export function classifyMessage(msg: {
  type: string
  content: string
  toolCalls?: unknown[]
  toolResults?: unknown[]
}): ClassifiedMessage {
  if (msg.type !== 'user' && msg.type !== 'assistant') {
    return { kind: 'SysInjected' }
  }

  const parts = parseContentParts(msg.content)
  const hasText = parts.some((p) => p.kind === 'text' && p.text.trim() !== '')

  if (msg.type === 'user') {
    for (const marker of SYS_INJECT_MARKERS) {
      if (msg.content.includes(marker)) return { kind: 'SysInjected' }
    }
    // 只认结构化 toolResults：正文里的 ⟪result⟫ 标记可能是会话文本伪造的，
    // 不能据此把一条真实用户消息判成工具结果而隐藏
    const hasResult = Array.isArray(msg.toolResults) && msg.toolResults.length > 0
    if (hasResult && !hasText) return { kind: 'ToolResult' }
    return { kind: 'UserInput' }
  }

  // assistant：同理，工具名取自结构化 toolCalls，不从正文标记里推断
  if (hasText) return { kind: 'AssistantText' }
  const calls = Array.isArray(msg.toolCalls) ? msg.toolCalls : []
  if (calls.length > 0) {
    const toolNames = calls
      .map((c) => (c as { name?: string }).name ?? '')
      .filter((n) => n !== '')
    const hasSignificantTool = toolNames.some((n) => SIGNIFICANT_TOOLS.has(n))
    return { kind: 'ToolCall', toolNames, hasSignificantTool }
  }
  if (parts.some((p) => p.kind === 'think')) return { kind: 'Thinking' }
  // 空 assistant 消息 —— 按文本处理
  return { kind: 'AssistantText' }
}

export interface SessionTitleSource {
  customTitle: string | null
  summary: string | null
  firstPrompt: string | null
  sessionId: string
}

export function sessionDisplayTitle(s: SessionTitleSource): string {
  return s.customTitle ?? s.summary ?? s.firstPrompt ?? s.sessionId.slice(0, 8)
}
