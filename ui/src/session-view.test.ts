// session-view.test.ts — SessionViewState 状态机单元测试
import { describe, it, expect } from 'vitest'
import {
  createSessionViewState,
  initFromTailPage,
  appendNewMessages,
  setWindow,
  prependOlderMessages,
  nextOlderOffset,
  type ViewMessage,
} from './session-view.ts'

function msg(uuid: string): ViewMessage {
  return {
    uuid,
    sessionId: 's1',
    type: 'user',
    content: 'x',
    parentToolUseId: null,
    timestamp: 0,
    origin: null,
  }
}

describe('createSessionViewState', () => {
  it('初始状态字段齐全', () => {
    const st = createSessionViewState('s1')
    expect(st.sessionId).toBe('s1')
    expect(st.messages).toHaveLength(0)
    expect(st.headOffset).toBe(0)
    expect(st.totalCount).toBe(0)
    expect(st.hasOlder).toBe(false)
    expect(st.tailAnchorUuid).toBeNull()
    expect(st.unreadCount).toBe(0)
  })
})

describe('initFromTailPage', () => {
  it('按服务端 offset 初始化窗口', () => {
    const st = createSessionViewState('s1')
    initFromTailPage(st, {
      messages: [msg('u1'), msg('u2')],
      hasMore: true,
      totalCount: 10,
      offset: 8,
    })
    expect(st.messages).toHaveLength(2)
    expect(st.headOffset).toBe(8)
    expect(st.totalCount).toBe(10)
    expect(st.hasOlder).toBe(true)
    expect(st.tailAnchorUuid).toBe('u2')
  })

  it('无 offset 时按 totalCount 反推', () => {
    const st = createSessionViewState('s1')
    initFromTailPage(st, { messages: [msg('u1'), msg('u2'), msg('u3')], hasMore: false, totalCount: 3 })
    expect(st.headOffset).toBe(0)
    expect(st.hasOlder).toBe(false)
  })

  it('空页把锚点置空', () => {
    const st = createSessionViewState('s1')
    initFromTailPage(st, { messages: [], hasMore: false, totalCount: 0 })
    expect(st.tailAnchorUuid).toBeNull()
  })
})

describe('appendNewMessages', () => {
  it('UUID 去重，只返回真正新增的消息', () => {
    const st = createSessionViewState('s1')
    initFromTailPage(st, { messages: [msg('u1'), msg('u2')], hasMore: false, totalCount: 2 })
    const fresh = appendNewMessages(st, [msg('u2'), msg('u3'), msg('u4')])
    expect(fresh.map((m) => m.uuid)).toEqual(['u3', 'u4'])
    expect(st.messages).toHaveLength(4)
    expect(st.tailAnchorUuid).toBe('u4')
  })

  it('totalCount 下界随隐含总数推进', () => {
    const st = createSessionViewState('s1')
    initFromTailPage(st, { messages: [msg('u1')], hasMore: false, offset: 5, totalCount: 6 })
    appendNewMessages(st, [msg('u2')])
    expect(st.totalCount).toBeGreaterThanOrEqual(7)
  })

  it('空数组直接返回空', () => {
    const st = createSessionViewState('s1')
    expect(appendNewMessages(st, [])).toHaveLength(0)
  })
})

describe('setWindow', () => {
  it('整窗替换并维护锚点与 hasOlder', () => {
    const st = createSessionViewState('s1')
    initFromTailPage(st, { messages: [msg('u1')], hasMore: false, totalCount: 1 })
    setWindow(st, [msg('a'), msg('b')], 10)
    expect(st.messages.map((m) => m.uuid)).toEqual(['a', 'b'])
    expect(st.headOffset).toBe(10)
    expect(st.tailAnchorUuid).toBe('b')
    expect(st.hasOlder).toBe(true)
  })
})

describe('prependOlderMessages', () => {
  it('新页插入窗口头部，保持顺序', () => {
    const st = createSessionViewState('s1')
    initFromTailPage(st, { messages: [msg('u3')], hasMore: true, offset: 2, totalCount: 3 })
    const fresh = prependOlderMessages(st, [msg('u1'), msg('u2')], 0)
    expect(fresh.map((m) => m.uuid)).toEqual(['u1', 'u2'])
    expect(st.messages.map((m) => m.uuid)).toEqual(['u1', 'u2', 'u3'])
    expect(st.headOffset).toBe(0)
    expect(st.hasOlder).toBe(false)
  })

  it('headOffset 只前进不后退', () => {
    const st = createSessionViewState('s1')
    initFromTailPage(st, { messages: [msg('u3')], hasMore: true, offset: 0, totalCount: 3 })
    prependOlderMessages(st, [msg('u0')], 0)
    expect(st.headOffset).toBe(0)
  })
})

describe('nextOlderOffset', () => {
  it('headOffset 为 0 时没有更早消息', () => {
    const st = createSessionViewState('s1')
    expect(nextOlderOffset(st, 50)).toBeNull()
  })

  it('正常向前推进一页', () => {
    const st = createSessionViewState('s1')
    initFromTailPage(st, { messages: [msg('u1')], hasMore: true, offset: 120, totalCount: 121 })
    expect(nextOlderOffset(st, 50)).toBe(70)
  })
})
