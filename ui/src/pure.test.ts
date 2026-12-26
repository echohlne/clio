import { describe, it, expect } from 'vitest'
import {
  relativeTime, escapeHtml, cwdShort,
  parseContentParts, classifyMessage, sessionDisplayTitle,
} from './pure.ts'

describe('escapeHtml', () => {
  it('escapes &, <, >, "', () => {
    expect(escapeHtml('a&b<c>d"e')).toBe('a&amp;b&lt;c&gt;d&quot;e')
  })
  it('leaves plain text untouched', () => {
    expect(escapeHtml('hello world')).toBe('hello world')
  })
})

describe('cwdShort', () => {
  it('keeps last two segments with Windows drive prefix', () => {
    expect(cwdShort('C:/Users/admin/Projects/clio')).toBe('C:/Projects/clio')
  })
  it('keeps path as-is when ≤ 2 segments', () => {
    expect(cwdShort('/home')).toBe('/home')
  })
  it('handles backslashes', () => {
    expect(cwdShort('D:\\workspaces\\clio\\ui')).toBe('D:/clio/ui')
  })
})

describe('parseContentParts', () => {
  it('returns single text part for plain text', () => {
    const parts = parseContentParts('hello')
    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatchObject({ kind: 'text', text: 'hello' })
  })
  it('parses tool block', () => {
    const parts = parseContentParts('⟪tool:Bash⟫ls⟪/tool⟫')
    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatchObject({ kind: 'tool', toolName: 'Bash', text: 'ls' })
  })
  it('parses think block', () => {
    const parts = parseContentParts('⟪think⟫reasoning⟪/think⟫')
    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatchObject({ kind: 'think', text: 'reasoning' })
  })
  it('parses result block', () => {
    const parts = parseContentParts('⟪result⟫output⟪/result⟫')
    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatchObject({ kind: 'result', text: 'output' })
  })
  it('preserves text before and after tool block', () => {
    const parts = parseContentParts('before ⟪tool:Read⟫path⟪/tool⟫ after')
    expect(parts).toHaveLength(3)
    expect(parts[0]).toMatchObject({ kind: 'text', text: 'before' })
    expect(parts[1]).toMatchObject({ kind: 'tool', toolName: 'Read' })
    expect(parts[2]).toMatchObject({ kind: 'text', text: 'after' })
  })
  it('escaped ⟪ is not parsed as a block', () => {
    // ZWSP after ⟪ means it was escaped at the Rust layer
    const escaped = '​'
    const parts = parseContentParts(`⟪${escaped}tool:Bash⟫ls⟪/tool⟫`)
    // should be a single text part, not a tool block
    expect(parts.every(p => p.kind === 'text')).toBe(true)
  })
})

describe('classifyMessage', () => {
  it('classifies plain user text as UserInput', () => {
    expect(classifyMessage({ type: 'user', content: 'hello' }).kind).toBe('UserInput')
  })
  it('classifies system-reminder as SysInjected', () => {
    expect(classifyMessage({ type: 'user', content: '<system-reminder>...</system-reminder>' }).kind).toBe('SysInjected')
  })
  it('classifies tool-results-only as ToolResult', () => {
    expect(classifyMessage({
      type: 'user', content: '',
      toolResults: [{ toolUseId: 'x', isError: false, summary: '' }],
    }).kind).toBe('ToolResult')
  })
  it('classifies assistant text', () => {
    expect(classifyMessage({ type: 'assistant', content: 'answer' }).kind).toBe('AssistantText')
  })
  it('classifies tool-call-only assistant message', () => {
    const result = classifyMessage({
      type: 'assistant',
      content: '⟪tool:Write⟫{}⟪/tool⟫',
      toolCalls: [{ id: 'x', name: 'Write', summary: '' }],
    })
    expect(result.kind).toBe('ToolCall')
    expect(result.hasSignificantTool).toBe(true)
  })
})

describe('sessionDisplayTitle', () => {
  it('prefers customTitle', () => {
    expect(sessionDisplayTitle({ customTitle: 'My Title', summary: 'sum', firstPrompt: 'fp', sessionId: 'abc123' }))
      .toBe('My Title')
  })
  it('falls back to firstPrompt if no title/summary', () => {
    expect(sessionDisplayTitle({ customTitle: null, summary: null, firstPrompt: 'First question', sessionId: 'abc123' }))
      .toBe('First question')
  })
  it('falls back to sessionId prefix if nothing else', () => {
    expect(sessionDisplayTitle({ customTitle: null, summary: null, firstPrompt: null, sessionId: 'abc12345-xyz' }))
      .toBe('abc12345')
  })
})

describe('relativeTime', () => {
  it('returns 刚刚 for now', () => {
    expect(relativeTime(Date.now())).toBe('刚刚')
  })
  it('returns minutes ago', () => {
    expect(relativeTime(Date.now() - 5 * 60_000)).toBe('5分钟前')
  })
})
