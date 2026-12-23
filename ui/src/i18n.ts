// i18n.ts — 中英文国际化支持
// 用法：import { t, applyI18n, setLang, getLang } from './i18n.ts'

type Lang = 'zh' | 'en'

const TRANSLATIONS: Record<Lang, Record<string, string>> = {
  zh: {
    // 菜单栏
    appearance: '外观',
    session: '会话',
    tags: '标签',
    service_status: '服务状态',
    hotkeys: '快捷键',
    // 侧栏
    sessions_label: '会话',
    refresh: '刷新会话列表 (F5)',
    search_placeholder: '按名称 / 目录筛选会话…',
    no_sessions: '无会话',
    loading_failed: '加载失败，正在重试…',
    // 会话 header
    select_session: '请选择一个会话',
    loading_messages: '加载消息中…',
    no_messages: '该会话暂无消息',
    // 设置弹窗标题
    sp_appearance: '外观',
    sp_session: '会话配置',
    sp_tags: '标签管理',
    sp_service: '服务状态',
    sp_hotkeys: '快捷键',
    // 外观设置
    theme: '主题',
    theme_dark: '深色',
    theme_light: '浅色',
    font_size: '字号',
    ui_font: '界面字体',
    mono_font: '等宽字体',
    lang_label: '语言',
    lang_zh: '中文',
    lang_en: 'English',
    // 会话设置
    view_mode: '视图模式',
    view_clean: '简洁',
    view_full: '完整',
    source_filter: '来源过滤',
    source_user: '仅用户',
    source_all: '全部',
    show_archived: '显示归档',
    archived_hide: '隐藏',
    archived_show: '显示',
    // 服务状态
    connection: '连接',
    claude_path: 'Claude 路径',
    re_detect: '重新检测',
    manual_specify: '手动指定…',
    detecting: '检测中…',
    not_found_claude: '未找到 Claude Code 可执行文件',
    // 右键菜单
    ctx_open_cwd: '在资源管理器中打开',
    ctx_open_terminal: '在终端中 Resume',
    ctx_copy_id: '复制会话 ID',
    ctx_copy_resume: '复制 resume 命令',
    ctx_rename: '重命名…',
    ctx_tag: '设置标签…',
    ctx_pin: '置顶会话',
    ctx_unpin: '取消置顶',
    ctx_fork: '分叉会话',
    ctx_archive: '归档会话',
    ctx_unarchive: '取消归档',
    ctx_export_html: '导出为 HTML…',
    ctx_export_jsonl: '导出为 JSONL…',
    // 状态栏
    connected: '● 已连接',
    disconnected: '● 未连接',
    total_count: '共 {n} 条',
    // 标签页
    close_tab: '关闭标签 (Ctrl+W)',
    close_left_tabs: '关闭左侧所有标签',
    close_right_tabs: '关闭右侧所有标签',
    close_other_tabs: '关闭其他标签',
    // 命令面板
    cmd_placeholder: '搜索会话名称或目录… (↑↓ 导航，Enter 打开，Esc 关闭)',
    no_match_session: '无匹配会话',
    // 会话内搜索
    in_session_search_placeholder: '在会话中搜索… (Enter 下一个)',
    prev: '↑',
    next: '↓',
    close_btn: '×',
    no_match: '无匹配',
    // 视图切换
    view_messages: '消息',
    view_calltree: '调用树',
    // 菜单栏右侧快捷入口
    find_in_session: '在会话中搜索 (Ctrl+F)',
    cmd_palette_btn: '命令面板 (Ctrl+K)',
    copy_cwd: '复制工作目录',
    copy_message: '复制消息内容',
    // 会话头信息胶囊
    meta_start: '开始',
    meta_last_active: '最后活动',
    meta_size: '大小',
    meta_count: '消息',
    meta_tokens: 'Token',
    // 侧栏会话分组
    session_group_pinned: '📌 置顶',
    session_group_today: '今天',
    session_group_yesterday: '昨天',
    session_group_week: '本周',
    session_group_month: '本月',
    session_group_older: '更早',
    // 调用树
    calltree_tokens: 'Token 用量',
    calltree_injection: '上下文注入 ({n} 条)',
    calltree_tree: '调用树',
    calltree_loading: '加载中…',
    calltree_no_data: 'Token 数据不可用',
    calltree_no_session: '请先选择一个会话',
    calltree_empty: '该会话暂无消息',
    calltree_empty_sub: '调用树在加载消息后可用',
    calltree_input: '输入',
    calltree_output: '输出',
    calltree_cache_read: '缓存读',
    calltree_cache_write: '缓存写',
    calltree_total: '总计',
    calltree_user: '用户',
    calltree_assistant: '助手',
    calltree_system: '系统',
    calltree_tool_call: 'TOOL→',
    calltree_tool_result: '工具结果',
    calltree_subagent: '子代理',
    calltree_subagent_result: '子代理结果',
    calltree_turn: '第 {n} 轮',
    calltree_tools_used: '{n} 次工具调用',
    calltree_status_ok: '成功',
    calltree_status_err: '失败',
    calltree_summary_title: '会话概览',
    calltree_stat_turns: '轮次',
    calltree_stat_tools: '工具调用',
    calltree_stat_errors: '失败',
    calltree_stat_duration: '总时长',
    calltree_overview: '概览',
    calltree_overview_sub: '基于会话消息与工具调用统计',
    calltree_gear: '更多',
    calltree_retry: '重试',
    // 调用树（时间轴树形视图 · 新版）
    calltree_loading_all: '正在加载整段会话…',
    calltree_search_placeholder: '搜索调用树（工具名 / 参数 / 结果 / 正文）…',
    calltree_filter_errors: '仅失败',
    calltree_filter_tool: '工具',
    calltree_filter_all: '全部',
    calltree_filter_by_tool: '点击按该工具过滤',
    calltree_expand_all: '展开全部',
    calltree_collapse_all: '折叠全部',
    calltree_refresh: '重新加载调用树',
    calltree_stat_messages: '消息',
    calltree_stat_tokens: 'Token',
    calltree_stats_title: '工具统计',
    calltree_stats_sub: '{kinds} 种 · {calls} 次调用',
    calltree_stats_more: '显示全部 {n} 种工具',
    calltree_stats_less: '仅显示前 {n} 种',
    calltree_calls: '{n} 次',
    calltree_errors_n: '{n} 失败',
    calltree_showing: '显示 {a} / {b} 个节点',
    calltree_nodes: '{n} 个节点',
    calltree_no_match: '没有匹配的节点',
    calltree_no_prompt: '（无用户输入）',
    calltree_sys_group: '系统注入 {n} 条',
    calltree_turn_collapsed: '已折叠 {n} 个节点，点击展开',
    calltree_pending: '未返回',
    calltree_jump: '在消息视图中定位',
    calltree_jump_not_found: '未找到该消息（可能已被删除）',
    calltree_expand: '展开全文',
    calltree_collapse: '收起',
    calltree_truncated: '会话较大，仅显示最近 {n} 条消息',
    calltree_strip_title: '工具调用序列：宽度≈耗时，红色=失败',
    calltree_col_tool: '工具',
    calltree_col_count: '次数',
    calltree_col_total: '总耗时',
    calltree_col_avg: '平均',
    calltree_col_err: '失败',
    // 导出
    export_html_failed: '导出 HTML 失败',
    export_jsonl_failed: '导出 JSONL 失败',
    exported_to: '已导出到 {path}',
    // 标签弹窗 / 标签管理
    tag_modal_label: '编辑标签',
    tag_del_prefix: '删除 ',
    tag_registry_empty: '暂无标签，请在下方新建',
    tag_pick_color: '点击更改颜色',
    tag_rename_hint: '单击标签名重命名',
    tag_new_name_placeholder: '新标签名称，回车新建',
    tag_assign_hint: '点击标签为当前会话勾选 / 取消',
    tag_add: '新建',
    save: '保存',
    cancel: '取消',
    confirm: '确定',
    rename_dialog: '重命名会话',
    // 快捷键
    hk_cmd_palette: '命令面板',
    hk_find: '会话内搜索',
    hk_close_tab: '关闭标签',
    hk_refresh: '刷新会话列表',
    hk_settings: '打开外观设置',
    hk_tab_prev: '上一个标签',
    hk_tab_next: '下一个标签',
    hk_capture_prompt: '按下新快捷键…',
    hk_reset_default: '恢复默认',
    // 消息渲染
    msg_role_user: '用户',
    msg_role_assistant: '助手',
    msg_role_system: '系统',
    injected_context_label: '🔧 上下文注入（系统消息）',
    copied: '已复制 ✓',
    copy_btn: '复制',
    tool_call_placeholder: '（仅含推理/工具内容，切换至完整模式查看）',
    export_thinking: '💭 推理',
    export_tool_call: '🔧 工具调用',
    export_tool_result: '📋 工具结果',
    // 空状态
    empty_hint: '从左侧选择会话以查看消息记录',
    empty_sub: 'Ctrl+K 打开命令面板快速跳转',
    // 信息行
    session_start: '开始 {t}',
    session_mod: '最后活动 {t}',
    session_count: '{n} 条',
    // 搜索
    searching: '搜索中…',
    no_match_msg: '无匹配消息',
    search_failed: '搜索失败',
    search_truncated: '命中过多，仅显示前 500 条',
    search_hit_hidden: '该命中在简洁模式下不显示（工具结果/推理），已定位到相邻消息',
    // 其他
    scroll_to_bottom: '回到底部',
    new_messages: '↓ {n} 条新消息，点击回到底部',
  },
  en: {
    // menubar
    appearance: 'Appearance',
    session: 'Session',
    tags: 'Tags',
    service_status: 'Service',
    hotkeys: 'Hotkeys',
    // sidebar
    sessions_label: 'Sessions',
    refresh: 'Refresh (F5)',
    search_placeholder: 'Filter by name / directory…',
    no_sessions: 'No sessions',
    loading_failed: 'Load failed, retrying…',
    // session header
    select_session: 'Select a session',
    loading_messages: 'Loading messages…',
    no_messages: 'No messages in this session',
    // settings popover titles
    sp_appearance: 'Appearance',
    sp_session: 'Session',
    sp_tags: 'Tag Manager',
    sp_service: 'Service',
    sp_hotkeys: 'Hotkeys',
    // appearance
    theme: 'Theme',
    theme_dark: 'Dark',
    theme_light: 'Light',
    font_size: 'Size',
    ui_font: 'UI Font',
    mono_font: 'Mono Font',
    lang_label: 'Language',
    lang_zh: '中文',
    lang_en: 'English',
    // session config
    view_mode: 'View',
    view_clean: 'Clean',
    view_full: 'Full',
    source_filter: 'Source',
    source_user: 'User only',
    source_all: 'All',
    show_archived: 'Archived',
    archived_hide: 'Hide',
    archived_show: 'Show',
    // service
    connection: 'Connection',
    claude_path: 'Claude path',
    re_detect: 'Re-detect',
    manual_specify: 'Browse…',
    detecting: 'Detecting…',
    not_found_claude: 'Claude Code not found',
    // context menu
    ctx_open_cwd: 'Open in Explorer',
    ctx_open_terminal: 'Resume in Terminal',
    ctx_copy_id: 'Copy Session ID',
    ctx_copy_resume: 'Copy Resume Command',
    ctx_rename: 'Rename…',
    ctx_tag: 'Edit Tags…',
    ctx_pin: 'Pin Session',
    ctx_unpin: 'Unpin Session',
    ctx_fork: 'Fork Session',
    ctx_archive: 'Archive',
    ctx_unarchive: 'Unarchive',
    ctx_export_html: 'Export as HTML…',
    ctx_export_jsonl: 'Export as JSONL…',
    // statusbar
    connected: '● Connected',
    disconnected: '● Disconnected',
    total_count: '{n} sessions',
    // tabs
    close_tab: 'Close Tab (Ctrl+W)',
    close_left_tabs: 'Close Tabs to the Left',
    close_right_tabs: 'Close Tabs to the Right',
    close_other_tabs: 'Close Other Tabs',
    // command palette
    cmd_placeholder: 'Search sessions… (↑↓ navigate, Enter open, Esc close)',
    no_match_session: 'No matching sessions',
    // in-session search
    in_session_search_placeholder: 'Search in session… (Enter next)',
    prev: '↑',
    next: '↓',
    close_btn: '×',
    no_match: 'No match',
    // view tabs
    view_messages: 'Messages',
    view_calltree: 'Call Tree',
    // menubar quick actions
    find_in_session: 'Find in session (Ctrl+F)',
    cmd_palette_btn: 'Command palette (Ctrl+K)',
    copy_cwd: 'Copy working directory',
    copy_message: 'Copy message text',
    // session header chips
    meta_start: 'Start',
    meta_last_active: 'Last active',
    meta_size: 'Size',
    meta_count: 'Messages',
    meta_tokens: 'Tokens',
    // sidebar session groups
    session_group_pinned: '📌 Pinned',
    session_group_today: 'Today',
    session_group_yesterday: 'Yesterday',
    session_group_week: 'This week',
    session_group_month: 'This month',
    session_group_older: 'Older',
    // call tree
    calltree_tokens: 'Token Usage',
    calltree_injection: 'Context Injection ({n})',
    calltree_tree: 'Call Tree',
    calltree_loading: 'Loading…',
    calltree_no_data: 'Token data unavailable',
    calltree_no_session: 'Select a session first',
    calltree_empty: 'No messages in this session',
    calltree_empty_sub: 'Call tree available after messages load',
    calltree_input: 'Input',
    calltree_output: 'Output',
    calltree_cache_read: 'Cache read',
    calltree_cache_write: 'Cache write',
    calltree_total: 'Total',
    calltree_user: 'User',
    calltree_assistant: 'Assistant',
    calltree_system: 'System',
    calltree_tool_call: 'TOOL→',
    calltree_tool_result: 'Tool result',
    calltree_subagent: 'Sub-agent',
    calltree_subagent_result: 'Sub-agent result',
    calltree_turn: 'Turn {n}',
    calltree_tools_used: '{n} tool calls',
    calltree_status_ok: 'OK',
    calltree_status_err: 'FAILED',
    calltree_summary_title: 'Session Overview',
    calltree_stat_turns: 'Turns',
    calltree_stat_tools: 'Tool calls',
    calltree_stat_errors: 'Failed',
    calltree_stat_duration: 'Duration',
    calltree_overview: 'Overview',
    calltree_overview_sub: 'Computed from session messages and tool calls',
    calltree_gear: 'More',
    calltree_retry: 'Retry',
    // call tree (timeline tree view · v2)
    calltree_loading_all: 'Loading the whole session…',
    calltree_search_placeholder: 'Search the call tree (tool / args / result / text)…',
    calltree_filter_errors: 'Failed only',
    calltree_filter_tool: 'Tool',
    calltree_filter_all: 'All',
    calltree_filter_by_tool: 'Click to filter by this tool',
    calltree_expand_all: 'Expand all',
    calltree_collapse_all: 'Collapse all',
    calltree_refresh: 'Reload call tree',
    calltree_stat_messages: 'Messages',
    calltree_stat_tokens: 'Tokens',
    calltree_stats_title: 'Tool stats',
    calltree_stats_sub: '{kinds} kinds · {calls} calls',
    calltree_stats_more: 'Show all {n} tools',
    calltree_stats_less: 'Show top {n} only',
    calltree_calls: '{n}×',
    calltree_errors_n: '{n} failed',
    calltree_showing: 'Showing {a} / {b} nodes',
    calltree_nodes: '{n} nodes',
    calltree_no_match: 'No matching nodes',
    calltree_no_prompt: '(no user prompt)',
    calltree_sys_group: '{n} system injections',
    calltree_turn_collapsed: '{n} nodes collapsed — click to expand',
    calltree_pending: 'No result',
    calltree_jump: 'Locate in messages',
    calltree_jump_not_found: 'Message not found (it may have been deleted)',
    calltree_expand: 'Show full text',
    calltree_collapse: 'Hide',
    calltree_truncated: 'Large session — showing the latest {n} messages',
    calltree_strip_title: 'Tool call sequence: width ≈ duration, red = failed',
    calltree_col_tool: 'Tool',
    calltree_col_count: 'Calls',
    calltree_col_total: 'Total',
    calltree_col_avg: 'Avg',
    calltree_col_err: 'Failed',
    // export
    export_html_failed: 'HTML export failed',
    export_jsonl_failed: 'JSONL export failed',
    exported_to: 'Exported to {path}',
    // tag modal / tag manager
    tag_modal_label: 'Edit Tags',
    tag_del_prefix: 'Remove ',
    tag_registry_empty: 'No tags yet — create one below',
    tag_pick_color: 'Click to change color',
    tag_rename_hint: 'Click tag name to rename',
    tag_new_name_placeholder: 'New tag name, press Enter',
    tag_assign_hint: 'Click a tag to toggle it for this session',
    tag_add: 'Create',
    save: 'Save',
    cancel: 'Cancel',
    confirm: 'OK',
    rename_dialog: 'Rename Session',
    // hotkeys
    hk_cmd_palette: 'Command Palette',
    hk_find: 'Find in Session',
    hk_close_tab: 'Close Tab',
    hk_refresh: 'Refresh Sessions',
    hk_settings: 'Open Appearance',
    hk_tab_prev: 'Previous Tab',
    hk_tab_next: 'Next Tab',
    hk_capture_prompt: 'Press new shortcut…',
    hk_reset_default: 'Reset Defaults',
    // message render
    msg_role_user: 'User',
    msg_role_assistant: 'Assistant',
    msg_role_system: 'System',
    injected_context_label: '🔧 Context Injection (system)',
    copied: 'Copied ✓',
    copy_btn: 'Copy',
    tool_call_placeholder: '(Tool/thinking only — switch to Full view)',
    export_thinking: '💭 Thinking',
    export_tool_call: '🔧 Tool call',
    export_tool_result: '📋 Tool result',
    // empty state
    empty_hint: 'Select a session from the left',
    empty_sub: 'Ctrl+K to open command palette',
    // meta
    session_start: 'Started {t}',
    session_mod: 'Modified {t}',
    session_count: '{n} messages',
    // search
    searching: 'Searching…',
    no_match_msg: 'No matching messages',
    search_failed: 'Search failed',
    search_truncated: 'Too many hits — showing the first 500',
    search_hit_hidden: 'This hit is hidden in Clean view (tool result / thinking) — jumped to a nearby message',
    // misc
    scroll_to_bottom: 'Scroll to bottom',
    new_messages: '↓ {n} new messages',
  },
}

let _lang: Lang = 'zh'

export function getLang(): Lang { return _lang }

export function setLang(lang: Lang): void {
  _lang = lang
  localStorage.setItem('clio-lang', lang)
  applyI18n()
}

export function loadLang(): Lang {
  const stored = localStorage.getItem('clio-lang')
  if (stored === 'en' || stored === 'zh') { _lang = stored; return _lang }
  // 自动检测浏览器语言
  const nav = navigator.language.toLowerCase()
  _lang = nav.startsWith('zh') ? 'zh' : 'en'
  return _lang
}

/** 翻译 key，支持 {n} / {t} 插值 */
export function t(key: string, vars?: Record<string, string | number>): string {
  const dict = TRANSLATIONS[_lang] ?? TRANSLATIONS.zh
  let val = dict[key] ?? TRANSLATIONS.zh[key] ?? key
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      val = val.replace(`{${k}}`, String(v))
    }
  }
  return val
}

/** 把 data-i18n / data-i18n-title / data-i18n-placeholder 属性翻译到对应 DOM */
export function applyI18n(): void {
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-i18n]'))) {
    const key = el.dataset['i18n']!
    el.textContent = t(key)
  }
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-i18n-title]'))) {
    const key = el.dataset['i18nTitle']!
    el.title = t(key)
  }
  for (const el of Array.from(document.querySelectorAll<HTMLInputElement>('[data-i18n-placeholder]'))) {
    const key = el.dataset['i18nPlaceholder']!
    el.placeholder = t(key)
  }
}
