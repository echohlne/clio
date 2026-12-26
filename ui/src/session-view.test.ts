import { describe, it, expect, beforeEach } from 'vitest'
import {
  createSessionViewState, initFromTailPage, appendNewMessages,
  prependOlderMessages, nextOlderOffset, sessionStore,
} from './session-view.ts'
import type { ViewMessage } from './session-view.ts'

function msg(uuid: string, offset = 0): ViewMessage {
  return {
    uuid,
    sessionId: 'test',
    type: 'user',
    content: 'x',
    parentToolUseId: null,
    timestamp: 1000 + offset,
    origin: null,
  }
}

beforeEach(() => {
  sessionStore.clear()
})

describe('initFromTailPage', () => {
  it('sets headOffset from server-provided offset', () => {
    const st = createSessionViewState('s1')
    initFromTailPage(st, { messages: [msg('a'), msg('b')], hasMore: true, totalCount: 10, offset: 8 })
    expect(st.headOffset).toBe(8)
    expect(st.hasOlder).toBe(true)
    expect(st.tailAnchorUuid).toBe('b')
  })
  it('falls back to totalCount - messages.length when offset absent', () => {
    const st = createSessionViewState('s1')
    initFromTailPage(st, { messages: [msg('a'), msg('b')], hasMore: false, totalCount: 5 })
    expect(st.headOffset).toBe(3)
  })
})

describe('appendNewMessages', () => {
  it('deduplicates by uuid', () => {
    const st = createSessionViewState('s1')
    st.messages = [msg('a'), msg('b')]
    const fresh = appendNewMessages(st, [msg('b'), msg('c')])
    expect(fresh).toHaveLength(1)
    expect(fresh[0]!.uuid).toBe('c')
    expect(st.messages).toHaveLength(3)
  })
  it('updates tailAnchorUuid to last new message', () => {
    const st = createSessionViewState('s1')
    appendNewMessages(st, [msg('x'), msg('y')])
    expect(st.tailAnchorUuid).toBe('y')
  })
})

describe('prependOlderMessages', () => {
  it('prepends and updates headOffset', () => {
    const st = createSessionViewState('s1')
    st.messages = [msg('c')]
    st.headOffset = 5
    prependOlderMessages(st, [msg('a'), msg('b')], 3)
    expect(st.messages).toHaveLength(3)
    expect(st.messages[0]!.uuid).toBe('a')
    expect(st.headOffset).toBe(3)
  })
  it('advances headOffset even when all messages are duplicates', () => {
    const st = createSessionViewState('s1')
    st.messages = [msg('a')]
    st.headOffset = 5
    prependOlderMessages(st, [msg('a')], 4)
    expect(st.headOffset).toBe(4)
  })
})

describe('nextOlderOffset', () => {
  it('returns null when at start', () => {
    const st = createSessionViewState('s1')
    st.headOffset = 0
    expect(nextOlderOffset(st, 50)).toBeNull()
  })
  it('returns max(0, headOffset - pageSize)', () => {
    const st = createSessionViewState('s1')
    st.headOffset = 30
    expect(nextOlderOffset(st, 50)).toBe(0)
    st.headOffset = 80
    expect(nextOlderOffset(st, 50)).toBe(30)
  })
})
