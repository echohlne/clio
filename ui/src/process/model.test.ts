// process/model.test.ts — buildModel / applyFilter / stripTools 单测
import { describe, it, expect } from 'vitest'
import {
  buildModel,
  applyFilter,
  stripTools,
  isPlausibleTs,
  toolDuration,
  oneLine,
} from './model.ts'
import type { ViewMessage } from '../session-view.ts'

// ── 辅助 ─────────────────────────────────────────────────────────────────────

const TS = 1_700_000_000_000 // 2023-11-14，可信范围内

function base(overrides: Partial<ViewMessage> = {}): ViewMessage {
  return {
    uuid: 'u0',
    sessionId: 's1',
    type: 'user',
    content: '',
    parentToolUseId: null,
    timestamp: TS,
    origin: null,
    ...overrides,
  }
}

function userMsg(uuid: string, content: string, ts = TS): ViewMessage {
  return base({ uuid, type: 'user', content, timestamp: ts })
}

function assistantMsg(uuid: string, content: string, ts = TS + 1000, toolCalls: ViewMessage['toolCalls'] = []): ViewMessage {
  return base({ uuid, type: 'assistant', content, timestamp: ts, toolCalls })
}

function toolResultMsg(uuid: string, toolUseId: string, isError = false, ts = TS + 2000): ViewMessage {
  return base({
    uuid,
    type: 'user',
    content: '',
    timestamp: ts,
    toolResults: [{ toolUseId, isError, summary: isError ? 'error output' : 'ok output' }],
  })
}

// ── isPlausibleTs ─────────────────────────────────────────────────────────────

describe('isPlausibleTs', () => {
  it('可信毫秒时间戳返回 true', () => {
    expect(isPlausibleTs(TS)).toBe(true)
  })
  it('0 返回 false', () => {
    expect(isPlausibleTs(0)).toBe(false)
  })
  it('秒级时间戳（< 1e12）返回 false', () => {
    expect(isPlausibleTs(1_700_000_000)).toBe(false)
  })
})

// ── toolDuration ──────────────────────────────────────────────────────────────

describe('toolDuration', () => {
  it('正常耗时计算', () => {
    expect(toolDuration(TS, TS + 3000)).toBe(3000)
  })
  it('结果早于调用返回 0', () => {
    expect(toolDuration(TS + 1000, TS)).toBe(0)
  })
  it('任一不可信返回 0', () => {
    expect(toolDuration(0, TS)).toBe(0)
  })
})

// ── stripTools ────────────────────────────────────────────────────────────────

describe('stripTools', () => {
  it('纯文本原样返回（trim）', () => {
    expect(stripTools('  hello world  ')).toBe('hello world')
  })
  it('去掉 tool 块，保留前后文本', () => {
    expect(stripTools('前⟪tool:Bash⟫{}⟪/tool⟫后')).toBe('前 后')
  })
  it('去掉 think 块', () => {
    expect(stripTools('⟪think⟫思考⟪/think⟫文字')).toBe('文字')
  })
  it('去掉 result 块', () => {
    expect(stripTools('⟪result⟫x⟪/result⟫')).toBe('')
  })
  it('复用 parseContentParts：载荷里的 ⟪/result⟫ 不截断 tool 块', () => {
    const raw = '⟪tool:Bash⟫{"cmd":"⟪result⟫x⟪/result⟫"}⟪/tool⟫'
    // tool 块被整体去掉，不产生文字片段
    expect(stripTools(raw)).toBe('')
  })
})

// ── oneLine ───────────────────────────────────────────────────────────────────

describe('oneLine', () => {
  it('把多余空白压成单个空格', () => {
    expect(oneLine('a  b\n\tc')).toBe('a b c')
  })
})

// ── buildModel ────────────────────────────────────────────────────────────────

describe('buildModel', () => {
  it('空消息返回空模型', () => {
    const m = buildModel([], false)
    expect(m.turns).toHaveLength(0)
    expect(m.msgCount).toBe(0)
  })

  it('一个完整轮次：用户 → 助手 → 工具 → 结果', () => {
    const msgs: ViewMessage[] = [
      userMsg('u1', '帮我做个测试'),
      assistantMsg('a1', '', TS + 1000, [{ id: 'tc1', name: 'Bash', summary: 'Bash ls' }]),
      toolResultMsg('r1', 'tc1', false, TS + 4000),
    ]
    const m = buildModel(msgs, false)
    expect(m.turns).toHaveLength(1)
    const turn = m.turns[0]!
    expect(turn.toolCount).toBe(1)
    expect(turn.errCount).toBe(0)
    expect(turn.roots).toHaveLength(1)
    const toolNode = turn.roots[0]!.children[0]!
    expect(toolNode.kind).toBe('tool')
    expect(toolNode.toolName).toBe('Bash')
    expect(toolNode.isError).toBe(false)
    expect(toolNode.durMs).toBe(3000)
  })

  it('工具失败时 isError=true、errCount 递增', () => {
    const msgs: ViewMessage[] = [
      userMsg('u1', '跑测试'),
      assistantMsg('a1', '', TS + 1000, [{ id: 'tc1', name: 'Bash', summary: 'cargo test' }]),
      toolResultMsg('r1', 'tc1', true, TS + 5000),
    ]
    const m = buildModel(msgs, false)
    expect(m.turns[0]!.errCount).toBe(1)
    expect(m.turns[0]!.roots[0]!.children[0]!.isError).toBe(true)
    expect(m.totalErrors).toBe(1)
  })

  it('两轮对话各独立计数', () => {
    const msgs: ViewMessage[] = [
      userMsg('u1', '第一个问题', TS),
      assistantMsg('a1', '回答一', TS + 1000, [{ id: 'tc1', name: 'Read', summary: 'Read a.ts' }]),
      toolResultMsg('r1', 'tc1', false, TS + 2000),
      userMsg('u2', '第二个问题', TS + 10000),
      assistantMsg('a2', '回答二', TS + 11000),
    ]
    const m = buildModel(msgs, false)
    expect(m.turns).toHaveLength(2)
    expect(m.turns[0]!.toolCount).toBe(1)
    expect(m.turns[1]!.toolCount).toBe(0)
    expect(m.totalTools).toBe(1)
  })

  it('sidechain 消息不计入主轮次、只挂到对应工具节点', () => {
    const agentMsg: ViewMessage = {
      ...base({ uuid: 'ag1', type: 'assistant', content: '子代理工作', timestamp: TS + 2000 }),
      sidechain: true,
      parentToolUseId: 'tc1',
    }
    const msgs: ViewMessage[] = [
      userMsg('u1', '问题'),
      assistantMsg('a1', '', TS + 1000, [{ id: 'tc1', name: 'Agent', summary: 'Agent ...' }]),
      agentMsg,
    ]
    const m = buildModel(msgs, false)
    expect(m.turns).toHaveLength(1)
    const toolNode = m.turns[0]!.roots[0]!.children[0]!
    expect(toolNode.children).toHaveLength(1)
    expect(toolNode.children[0]!.kind).toBe('subagent')
  })

  it('truncated 标志传递到模型', () => {
    expect(buildModel([], true).truncated).toBe(true)
    expect(buildModel([], false).truncated).toBe(false)
  })
})

// ── applyFilter ───────────────────────────────────────────────────────────────

describe('applyFilter', () => {
  function makeModel(): ReturnType<typeof buildModel> {
    const msgs: ViewMessage[] = [
      userMsg('u1', '问题'),
      assistantMsg('a1', '', TS + 1000, [
        { id: 'tc1', name: 'Bash', summary: 'Bash ls' },
        { id: 'tc2', name: 'Read', summary: 'Read a.ts' },
      ]),
      toolResultMsg('r1', 'tc1', true, TS + 2000),
      toolResultMsg('r2', 'tc2', false, TS + 3000),
    ]
    return buildModel(msgs, false)
  }

  it('空过滤全部可见', () => {
    const m = makeModel()
    const { shown } = applyFilter(m, { query: '', errOnly: false, tool: 'all' })
    expect(shown).toBe(m.nodeTotal)
  })

  it('errOnly 只显示失败节点', () => {
    const m = makeModel()
    applyFilter(m, { query: '', errOnly: true, tool: 'all' })
    const tools = m.turns[0]!.roots[0]!.children
    expect(tools.find((n) => n.toolName === 'Bash')?.visible).toBe(true)
    expect(tools.find((n) => n.toolName === 'Read')?.visible).toBe(false)
  })

  it('按工具名过滤', () => {
    const m = makeModel()
    applyFilter(m, { query: '', errOnly: false, tool: 'Read' })
    const tools = m.turns[0]!.roots[0]!.children
    expect(tools.find((n) => n.toolName === 'Read')?.visible).toBe(true)
    expect(tools.find((n) => n.toolName === 'Bash')?.visible).toBe(false)
  })

  it('关键词搜索命中工具参数', () => {
    const m = makeModel()
    applyFilter(m, { query: 'a.ts', errOnly: false, tool: 'all' })
    const tools = m.turns[0]!.roots[0]!.children
    expect(tools.find((n) => n.toolName === 'Read')?.matchSelf).toBe(true)
  })
})
