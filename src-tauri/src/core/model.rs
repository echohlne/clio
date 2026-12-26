// model.rs — 统一数据模型（分层模型：最小公约数 + extra 扩展字段）
//
// 展示层只依赖这里的类型。各工具特有的信息放 extra，
// 展示层根据 source（工具类型）决定如何解读 extra。
//
// Message.content 为字符串：工具调用块由适配器编码为
//   ⟪tool:Name⟫{json}⟪/tool⟫
// 工具结果块编码为
//   ⟪result⟫{json}⟪/result⟫
// 与渲染层 classifyMessage 的约定一致。结构化原文放 extra.blocks 备用。

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

fn skip_bool(b: &bool) -> bool {
    !*b
}

// ── 工具调用结构（调用树用）─────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallInfo {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolResultInfo {
    #[serde(rename = "toolUseId")]
    pub tool_use_id: String,
    #[serde(default)]
    pub is_error: bool,
    #[serde(default)]
    pub summary: String,
}

// ── 会话 ──────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    /// 全局唯一（source + 原始 id 组合，由适配器负责生成）
    pub id: String,
    /// 数据来源工具标识：`claude` / `codex` / ...
    pub source: String,
    /// 原始会话 id（如 Claude 的 sessionId）
    /// 同时暴露为 sessionId 供前端渲染层直接使用（兼容 sesward API 形状）
    #[serde(rename = "sessionId", alias = "nativeId")]
    pub native_id: String,
    /// 工作目录（人类可读）
    pub cwd: String,
    /// 首条用户输入（列表预览用）
    pub first_prompt: Option<String>,
    pub last_modified: u64, // Unix ms
    pub created_at: u64,    // Unix ms
    pub archived: bool,
    pub tags: Vec<String>,
    pub custom_title: Option<String>,
    /// 置顶：始终显示在列表顶部的独立分组
    #[serde(default, skip_serializing_if = "skip_bool")]
    pub pinned: bool,
    pub file_size: u64,
    /// 是否由人在终端发起（false = 工具/子代理/API 产生）
    pub is_human_initiated: bool,
    /// 工具特有字段：Claude 放 gitBranch 等
    #[serde(default)]
    pub extra: HashMap<String, serde_json::Value>,
}

// ── 消息 ──────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    /// 前端用 uuid 字段做去重/锚点，alias 对齐
    #[serde(rename = "uuid", alias = "id")]
    pub id: String,
    #[serde(rename = "sessionId")]
    pub session_id: String,
    /// "user" | "assistant" | "system"（序列化为 `type` 字段，对齐渲染层）
    #[serde(rename = "type")]
    pub msg_type: String,
    /// 文本内容；工具块编码为 ⟪tool:Name⟫{json}⟪/tool⟫
    pub content: String,
    #[serde(rename = "parentToolUseId")]
    pub parent_tool_use_id: Option<String>,
    pub timestamp: u64,
    /// 来源标识（injected-context / sidechain 等）
    pub origin: Option<String>,
    /// 父消息 uuid（对话树回溯链）
    #[serde(
        rename = "parentUuid",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub parent_uuid: Option<String>,
    /// 子代理/侧链消息标记
    #[serde(default, skip_serializing_if = "skip_bool")]
    pub sidechain: bool,
    /// 本条 assistant 消息发起的工具调用（tool_use id + 摘要）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_calls: Vec<ToolCallInfo>,
    /// 本条 user 消息携带的工具结果（按 toolUseId 与调用配对）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_results: Vec<ToolResultInfo>,
    #[serde(default)]
    pub extra: HashMap<String, serde_json::Value>,
}

// ── 分页 ──────────────────────────────────────────────────────────────────────

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePage {
    pub messages: Vec<Message>,
    pub cursor: Option<String>,
    pub has_more: bool,
    pub total_count: Option<usize>,
    /// 本页第一条消息在整份会话里的绝对 offset —— 前端分页以服务端给的值为准，
    /// 不再自己从 cursor 反推（避免去重后 offset 漂移导致跳消息）。
    /// `None` = 适配器未提供，前端回退到 cursor / totalCount 反推；
    /// 不能用 `usize` + `#[serde(default)]`（会被序列化成 0，前端无法区分「没给」和「第一页」）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset: Option<usize>,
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
