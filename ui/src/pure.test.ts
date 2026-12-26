// pure.test.ts — pure.ts 纯函数单元测试
import { describe, it, expect } from 'vitest'
import {
  parseContentParts,
  cwdShort,
  classifyMessage,
  sessionDisplayTitle,
  escapeHtml,
  relativeTime,
} from './pure.ts'

// ── parseContentParts ─────────────────────────────────────────────────────────

describe('parseContentParts', () => {
  it('纯文本', () => {
    const parts = parseContentParts('hello world')
    expect(parts).toHaveLength(1)
    expect(parts[0]).toEqual({ kind: 'text', text: 'hello world' })
  })

  it('单个 think 块', () => {
    const parts = parseContentParts('⟪think⟫思考内容⟪/think⟫')
    expect(parts).toHaveLength(1)
    expect(parts[0]).toEqual({ kind: 'think', text: '思考内容' })
  })

  it('单个 tool 块', () => {
    const parts = parseContentParts('⟪tool:Bash⟫{"command":"ls"}⟪/tool⟫')
    expect(parts).toHaveLength(1)
    expect(parts[0]).toEqual({ kind: 'tool', text: '{"command":"ls"}', toolName: 'Bash' })
  })

  it('单个 result 块', () => {
    const parts = parseContentParts('⟪result⟫{"output":"ok"}⟪/result⟫')
    expect(parts).toHaveLength(1)
    expect(parts[0]).toEqual({ kind: 'result', text: '{"output":"ok"}' })
  })

  it('混合：文本 + tool + 文本', () => {
    const raw = '开头⟪tool:Read⟫{"file_path":"a.ts"}⟪/tool⟫结尾'
    const parts = parseContentParts(raw)
    expect(parts).toHaveLength(3)
    expect(parts[0]).toMatchObject({ kind: 'text', text: '开头' })
    expect(parts[1]).toMatchObject({ kind: 'tool', toolName: 'Read' })
    expect(parts[2]).toMatchObject({ kind: 'text', text: '结尾' })
  })

  it('空字符串返回单个空文本片段', () => {
    const parts = parseContentParts('')
    expect(parts).toHaveLength(1)
    expect(parts[0]).toEqual({ kind: 'text', text: '' })
  })

  it('转义的 ⟪（零宽字符）不被当作真实标记', () => {
    // 解析层把用户正文里的 ⟪ 转义为 ⟪\u200B
    const escaped = '⟪\u200Btool:Bash⟫{}⟪/tool⟫'
    const parts = parseContentParts(escaped)
    // 整体视为文本，不产生 tool 块
    expect(parts.every((p) => p.kind === 'text')).toBe(true)
  })

  it('载荷里出现 ⟪/result⟫ 不截断 tool 块', () => {
    // 以前用通配关闭标记的 bug：⟪result⟫ 在 tool 载荷里会过早截断
    const raw = '⟪tool:Bash⟫{"cmd":"echo ⟪result⟫x⟪/result⟫"}⟪/tool⟫'
    const parts = parseContentParts(raw)
    // 因为 tool 和 result 是不同的关闭标记，不会互相截断
    expect(parts.some((p) => p.kind === 'tool')).toBe(true)
  })
})

// ── cwdShort ──────────────────────────────────────────────────────────────────

describe('cwdShort', () => {
  it('超过两段时只保留最后两段（Windows 路径）', () => {
    expect(cwdShort('D:\\workspaces\\clio\\src-tauri')).toBe('D:/clio/src-tauri')
  })

  it('两段以内原样返回', () => {
    expect(cwdShort('D:\\clio')).toBe('D:/clio')
  })

  it('Unix 路径保留根前缀', () => {
    expect(cwdShort('/home/user/projects/clio')).toBe('/projects/clio')
  })

  it('空字符串原样返回', () => {
    expect(cwdShort('')).toBe('')
  })
})

// ── classifyMessage ───────────────────────────────────────────────────────────

describe('classifyMessage', () => {
  it('system 类型 → SysInjected', () => {
    expect(classifyMessage({ type: 'system', content: '…' }).kind).toBe('SysInjected')
  })

  it('含 <system-reminder> 的 user 消息 → SysInjected', () => {
    expect(classifyMessage({ type: 'user', content: '<system-reminder>…' }).kind).toBe('SysInjected')
  })

  it('纯文本 user 消息 → UserInput', () => {
    expect(classifyMessage({ type: 'user', content: 'hello' }).kind).toBe('UserInput')
  })

  it('只有 toolResults 且无文本的 user 消息 → ToolResult', () => {
    const result = classifyMessage({
      type: 'user',
      content: '',
      toolResults: [{ toolUseId: 'x', isError: false, summary: '' }],
    })
    expect(result.kind).toBe('ToolResult')
  })

  it('有文本的 assistant 消息 → AssistantText', () => {
    expect(classifyMessage({ type: 'assistant', content: '答复正文' }).kind).toBe('AssistantText')
  })

  it('只有 toolCalls 的 assistant 消息 → ToolCall，含工具名', () => {
    const result = classifyMessage({
      type: 'assistant',
      content: '',
      toolCalls: [{ id: '1', name: 'Write', summary: '' }],
    })
    expect(result.kind).toBe('ToolCall')
    expect(result.toolNames).toContain('Write')
    expect(result.hasSignificantTool).toBe(true)
  })

  it('只有 think 块的 assistant 消息 → Thinking', () => {
    expect(classifyMessage({ type: 'assistant', content: '⟪think⟫…⟪/think⟫' }).kind).toBe('Thinking')
  })
})

// ── sessionDisplayTitle ───────────────────────────────────────────────────────

describe('sessionDisplayTitle', () => {
  it('优先 customTitle', () => {
    expect(sessionDisplayTitle({ customTitle: '自定义', summary: 'sum', firstPrompt: 'fp', sessionId: 'sid' })).toBe('自定义')
  })

  it('其次 summary', () => {
    expect(sessionDisplayTitle({ customTitle: null, summary: 'sum', firstPrompt: 'fp', sessionId: 'sid' })).toBe('sum')
  })

  it('再次 firstPrompt', () => {
    expect(sessionDisplayTitle({ customTitle: null, summary: null, firstPrompt: 'fp', sessionId: 'sid' })).toBe('fp')
  })

  it('最后截取 sessionId 前 8 位', () => {
    expect(sessionDisplayTitle({ customTitle: null, summary: null, firstPrompt: null, sessionId: 'abcdef1234' })).toBe('abcdef12')
  })
})

// ── escapeHtml ────────────────────────────────────────────────────────────────

describe('escapeHtml', () => {
  it('转义所有特殊字符', () => {
    expect(escapeHtml('<script>&"</script>')).toBe('&lt;script&gt;&amp;&quot;&lt;/script&gt;')
  })

  it('普通字符不变', () => {
    expect(escapeHtml('hello world')).toBe('hello world')
  })
})

// ── relativeTime ──────────────────────────────────────────────────────────────

describe('relativeTime', () => {
  it('30 秒前 → 刚刚', () => {
    expect(relativeTime(Date.now() - 30_000)).toBe('刚刚')
  })

  it('5 分钟前 → N分钟前', () => {
    const result = relativeTime(Date.now() - 5 * 60_000)
    expect(result).toMatch(/^\d+分钟前$/)
  })

  it('3 小时前 → N小时前', () => {
    const result = relativeTime(Date.now() - 3 * 3_600_000)
    expect(result).toMatch(/^\d+小时前$/)
  })

  it('2 天前 → N天前', () => {
    const result = relativeTime(Date.now() - 2 * 86_400_000)
    expect(result).toMatch(/^\d+天前$/)
  })
})
