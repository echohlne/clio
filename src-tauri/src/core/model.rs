// model.rs — 统一数据模型（分层模型：最小公约数 + extra 扩展字段）
//
// 展示层只依赖这里的类型。各工具特有的信息放 extra，
// 展示层根据 source（工具类型）决定如何解读 extra。

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

// ── 会话 ──────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    /// 全局唯一（source + 原始 id 组合，由适配器负责生成）
    pub id: String,
    /// 数据来源工具标识：`claude` / `codex` / ...
    pub source: String,
    /// 原始会话 id（如 Claude 的 sessionId）
    pub native_id: String,
    /// 工作目录（人类可读）
    pub cwd: String,
    /// 首条用户输入（列表预览用）
    pub first_prompt: Option<String>,
    pub last_modified: u64,   // Unix ms
    pub created_at: u64,      // Unix ms
    pub archived: bool,
    pub tags: Vec<String>,
    pub custom_title: Option<String>,
    pub file_size: u64,
    /// 是否由人在终端发起（false = 工具/子代理/API 产生）
    pub is_human_initiated: bool,
    /// 工具特有字段：Claude 放 gitBranch/tokenUsage 等
    #[serde(default)]
    pub extra: HashMap<String, serde_json::Value>,
}

// ── 消息 ──────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Assistant,
    System,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MessageContent {
    /// 纯文本（大多数消息）
    Text(String),
    /// 结构化块：tool_use / tool_result / thinking 等
    Blocks(Vec<ContentBlock>),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentBlock {
    /// 块类型：`text` / `tool_use` / `tool_result` / `thinking` / ...
    pub block_type: String,
    /// text 块的文本内容
    pub text: Option<String>,
    /// 工具名（tool_use）
    pub tool_name: Option<String>,
    /// 工具输入/输出（JSON）
    pub payload: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub session_id: String,
    pub role: Role,
    pub content: MessageContent,
    pub timestamp: u64,
    /// 归属的工具调用（结果消息挂在对应 tool_use 之下）
    pub parent_tool_use_id: Option<String>,
    /// 来源标识（如 injected-context / sidechain）
    pub origin: Option<String>,
    #[serde(default)]
    pub extra: HashMap<String, serde_json::Value>,
}

// ── 分页 ──────────────────────────────────────────────────────────────────────

/// 不透明游标 — 适配器可自由编码（base64 JSON 等），核心层与展示层不解读
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Cursor {
    pub opaque: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePage {
    pub messages: Vec<Message>,
    pub cursor: Option<String>,
    pub has_more: bool,
    pub total_count: Option<usize>,
}

// ── 搜索 ──────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub message_id: String,
    pub session_id: String,
    pub snippet: String,
}

// ── 用量 ──────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_creation_tokens: u64,
}
