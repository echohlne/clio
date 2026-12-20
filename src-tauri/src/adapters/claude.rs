// claude.rs — Claude Code 适配器（Layer 3/4）
//
// 读取 Claude Code 写入的 JSONL 会话文件：
//   <home>/.claude/projects/<cwd-encoded>/<sessionId>.jsonl
//
// 实现 SessionStore trait，把 Claude 私有格式翻译成统一 core::model。
// 工具调用块编码为 ⟪tool:Name⟫{json}⟪/tool⟫、工具结果块编码为 ⟪result⟫{json}⟪/result⟫
// （与渲染层 classifyMessage 约定一致）。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::{Context, Result};
use async_trait::async_trait;
use chrono;
use serde::Deserialize;

use crate::core::model::{
    Message, MessagePage, SearchHit, Session, TokenUsage, ToolCallInfo, ToolResultInfo,
};
use crate::core::store::{ListOpts, SessionStore};
use crate::storage::Storage;

pub struct ClaudeAdapter {
    storage: Arc<dyn Storage>,
}

impl ClaudeAdapter {
    pub fn new(storage: Arc<dyn Storage>) -> Self {
        Self { storage }
    }

    fn projects_root(&self) -> PathBuf {
        self.storage.home_dir().join(".claude").join("projects")
    }

    fn session_path(&self, native_id: &str) -> Result<PathBuf> {
        // native_id 可能包含非法文件名字符，做基本清洗防路径穿越
        if native_id.contains("..") || native_id.contains('/') || native_id.contains('\\') {
            return Err(anyhow::anyhow!("invalid session id"));
        }
        let root = self.projects_root();
        for dir_entry in
            std::fs::read_dir(&root).with_context(|| format!("read_dir {}", root.display()))?
        {
            let dir = dir_entry?.path();
            let candidate = dir.join(format!("{}.jsonl", native_id));
            if candidate.exists() {
                return Ok(candidate);
            }
        }
        Err(anyhow::anyhow!("session not found: {}", native_id))
    }
}

// ── JSONL 内部结构（Claude 私有）────────────────────────────────────────────

#[derive(Debug, Deserialize)]
struct RawEntry {
    #[serde(rename = "type")]
    entry_type: Option<String>,
    uuid: Option<String>,
    #[serde(rename = "parentUuid")]
    parent_uuid: Option<String>,
    #[serde(rename = "isSidechain", default)]
    is_sidechain: bool,
    #[serde(rename = "sessionId")]
    session_id: Option<String>,
    #[serde(rename = "parentToolUseId")]
    parent_tool_use_id: Option<String>,
    timestamp: Option<serde_json::Value>,
    message: Option<RawMessage>,
    cwd: Option<String>,
    #[serde(rename = "gitBranch")]
    git_branch: Option<String>,
    #[serde(rename = "promptSource", alias = "prompt_source")]
    prompt_source: Option<String>,
    /// origin.kind: "human" = 人在终端发起；缺失/其他 = SDK/子代理/API
    origin: Option<RawOrigin>,
}

#[derive(Debug, Deserialize)]
struct RawOrigin {
    kind: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawMessage {
    role: Option<String>,
    content: Option<serde_json::Value>,
    usage: Option<RawUsage>,
}

#[derive(Debug, Deserialize)]
struct RawUsage {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    cache_read_input_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
}

// ── 解析辅助 ─────────────────────────────────────────────────────────────────

fn parse_ts(v: &Option<serde_json::Value>) -> u64 {
    match v {
        Some(serde_json::Value::Number(n)) => n.as_f64().map(|f| f as u64).unwrap_or(0),
        // Claude JSONL 的 timestamp 是 RFC3339/ISO8601 字符串（含毫秒与时区偏移）
        Some(serde_json::Value::String(s)) => chrono::DateTime::parse_from_rfc3339(s)
            .ok()
            .map(|dt| dt.timestamp_millis() as u64)
            .unwrap_or(0),
        _ => 0,
    }
}

/// 工具调用摘要：Bash 取 command，Read/Write/Edit 取 file_path，Agent 取 description
fn tool_call_summary(name: &str, input: &serde_json::Value) -> String {
    let pick = |k: &str| input.get(k).and_then(|v| v.as_str()).map(|s| s.to_string());
    let s = pick("command")
        .or_else(|| pick("file_path"))
        .or_else(|| pick("notebook_path"))
        .or_else(|| pick("description"))
        .or_else(|| pick("pattern"))
        .unwrap_or_default();
    let s: String = s.chars().take(120).collect();
    format!("{} {}", name, s).trim().to_string()
}

/// content 数组 → 渲染层字符串 + 工具调用/结果结构（调用树用）。
/// text 块直接拼接；tool_use 编码为 ⟪tool:Name⟫{json}⟪/tool⟫，
/// tool_result 编码为 ⟪result⟫{json}⟪/result⟫。
#[allow(clippy::type_complexity)]
fn extract_content_and_tools(
    content: &serde_json::Value,
) -> (String, Vec<ToolCallInfo>, Vec<ToolResultInfo>) {
    let mut tool_calls = Vec::new();
    let mut tool_results = Vec::new();
    match content {
        serde_json::Value::String(s) => (s.clone(), tool_calls, tool_results),
        serde_json::Value::Array(arr) => {
            let mut out = String::new();
            for item in arr {
                let block_type = item.get("type").and_then(|t| t.as_str()).unwrap_or("");
                match block_type {
                    "text" => {
                        if let Some(t) = item.get("text").and_then(|t| t.as_str()) {
                            out.push_str(t);
                        }
                    }
                    "tool_use" | "tool_result" => {
                        let name = item.get("name").and_then(|n| n.as_str()).unwrap_or("tool");
                        let payload = match block_type {
                            "tool_use" => item
                                .get("input")
                                .cloned()
                                .unwrap_or(serde_json::Value::Null),
                            _ => item
                                .get("content")
                                .cloned()
                                .unwrap_or(serde_json::Value::Null),
                        };
                        if block_type == "tool_use" {
                            out.push_str(&format!("⟪tool:{}⟫{}⟪/tool⟫", name, payload));
                        } else {
                            // tool_result 单独编码为 ⟪result⟫：渲染层 classifyMessage 靠它识别
                            // 「纯工具结果」消息，避免把结果当成用户输入再画出工具徽标。
                            out.push_str(&format!("⟪result⟫{}⟪/result⟫", payload));
                        }
                        if block_type == "tool_use" {
                            let id = item
                                .get("id")
                                .and_then(|i| i.as_str())
                                .unwrap_or("")
                                .to_string();
                            tool_calls.push(ToolCallInfo {
                                summary: tool_call_summary(name, &payload),
                                name: name.to_string(),
                                id,
                            });
                        } else {
                            let tu_id = item
                                .get("tool_use_id")
                                .and_then(|i| i.as_str())
                                .unwrap_or("")
                                .to_string();
                            let is_error = item
                                .get("is_error")
                                .and_then(|e| e.as_bool())
                                .unwrap_or(false);
                            let summary_src = match &payload {
                                serde_json::Value::String(s) => s.clone(),
                                serde_json::Value::Array(a) => a
                                    .iter()
                                    .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                                    .collect::<Vec<_>>()
                                    .join(" "),
                                _ => String::new(),
                            };
                            tool_results.push(ToolResultInfo {
                                tool_use_id: tu_id,
                                is_error,
                                summary: summary_src.chars().take(120).collect(),
                            });
                        }
                    }
                    _ => { /* thinking 等其他块：跳过（完整模式后续迭代） */ }
                }
            }
            (out, tool_calls, tool_results)
        }
        _ => (String::new(), tool_calls, tool_results),
    }
}

/// 纯文本（first_prompt 预览用，不含工具块编码）
fn extract_text(content: &serde_json::Value) -> String {
    match content {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Array(arr) => arr
            .iter()
            .filter_map(|item| {
                if item.get("type").and_then(|t| t.as_str()) == Some("text") {
                    item.get("text")
                        .and_then(|t| t.as_str())
                        .map(|s| s.to_string())
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

fn encode_cursor(offset: usize) -> String {
    use base64::Engine;
    let json = format!("{{\"offset\":{}}}", offset);
    base64::engine::general_purpose::STANDARD.encode(json.as_bytes())
}

fn decode_cursor(cursor: &str) -> Option<usize> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(cursor)
        .ok()?;
    let json: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    json.get("offset")
        .and_then(|o| o.as_u64())
        .map(|n| n as usize)
}

fn parse_messages(lines: &[String], session_id: &str) -> Vec<Message> {
    let mut messages = Vec::new();
    for line in lines {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let entry: RawEntry = match serde_json::from_str(line) {
            Ok(e) => e,
            Err(_) => continue,
        };
        if let Some(msg) = &entry.message {
            let msg_type = match msg.role.as_deref() {
                Some("user") => "user",
                Some("assistant") => "assistant",
                _ => "system",
            };
            let content_val = match &msg.content {
                Some(c) => c,
                None => continue,
            };
            let (content, tool_calls, tool_results) = extract_content_and_tools(content_val);
            if content.is_empty() && tool_calls.is_empty() && tool_results.is_empty() {
                continue;
            }

            let origin = entry.entry_type.as_deref().and_then(|t| match t {
                "sidechain" => Some("sidechain".to_string()),
                _ => None,
            });

            let mut extra = HashMap::new();
            if let Some(u) = &msg.usage {
                extra.insert(
                    "tokenUsage".to_string(),
                    serde_json::json!({
                        "inputTokens": u.input_tokens,
                        "outputTokens": u.output_tokens,
                        "cacheReadTokens": u.cache_read_input_tokens,
                        "cacheCreationTokens": u.cache_creation_input_tokens,
                    }),
                );
            }

            messages.push(Message {
                id: entry
                    .uuid
                    .clone()
                    .unwrap_or_else(|| format!("auto-{}", messages.len())),
                session_id: entry
                    .session_id
                    .clone()
                    .unwrap_or_else(|| session_id.to_string()),
                msg_type: msg_type.to_string(),
                content,
                parent_tool_use_id: entry.parent_tool_use_id.clone(),
                parent_uuid: entry.parent_uuid.clone(),
                sidechain: entry.is_sidechain,
                tool_calls,
                tool_results,
                timestamp: parse_ts(&entry.timestamp),
                origin,
                extra,
            });
        }
    }
    messages
}

// ── SessionStore 实现 ────────────────────────────────────────────────────────

#[async_trait]
impl SessionStore for ClaudeAdapter {
    fn source(&self) -> &'static str {
        "claude"
    }

    async fn list_sessions(&self, opts: &ListOpts) -> Result<Vec<Session>> {
        let root = self.projects_root();
        let mut sessions = Vec::new();

        for dir_res in
            std::fs::read_dir(&root).with_context(|| format!("read_dir {}", root.display()))?
        {
            let dir = dir_res?.path();
            if !dir.is_dir() {
                continue;
            }
            for file_res in std::fs::read_dir(&dir)? {
                let path = file_res?.path();
                if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                    continue;
                }

                if let Ok(session) = self.read_summary(&path).await {
                    if !opts.include_archived && session.archived {
                        continue;
                    }
                    if opts.human_only && !session.is_human_initiated {
                        continue;
                    }
                    if let Some(q) = &opts.search {
                        let q = q.to_lowercase();
                        let hay = format!(
                            "{} {} {} {}",
                            session.cwd,
                            session.first_prompt.as_deref().unwrap_or(""),
                            session.custom_title.as_deref().unwrap_or(""),
                            session.tags.join(" "),
                        )
                        .to_lowercase();
                        if !hay.contains(&q) {
                            continue;
                        }
                    }
                    sessions.push(session);
                }
            }
        }

        sessions.sort_by_key(|s| std::cmp::Reverse(s.last_modified));
        Ok(sessions)
    }

    async fn get_session(&self, native_id: &str) -> Result<Session> {
        let path = self.session_path(native_id)?;
        self.read_summary(&path).await
    }

    async fn get_messages(
        &self,
        native_id: &str,
        cursor: Option<&str>,
        page_size: usize,
    ) -> Result<MessagePage> {
        let path = self.session_path(native_id)?;
        let lines = self.storage.read_lines(&path).await?;
        let all = parse_messages(&lines, native_id);
        let total = all.len();
        let offset = cursor.and_then(decode_cursor).unwrap_or(0);
        let slice: Vec<Message> = all.into_iter().skip(offset).take(page_size).collect();
        let has_more = offset + slice.len() < total;
        Ok(MessagePage {
            cursor: if has_more {
                Some(encode_cursor(offset + slice.len()))
            } else {
                None
            },
            has_more,
            total_count: Some(total),
            messages: slice,
        })
    }

    async fn get_last_messages(&self, native_id: &str, count: usize) -> Result<MessagePage> {
        let path = self.session_path(native_id)?;
        let lines = self.storage.read_lines(&path).await?;
        let all = parse_messages(&lines, native_id);
        let total = all.len();
        let start = total.saturating_sub(count);
        Ok(MessagePage {
            cursor: None,
            has_more: start > 0,
            total_count: Some(total),
            messages: all.into_iter().skip(start).collect(),
        })
    }

    async fn get_usage(&self, native_id: &str) -> Result<TokenUsage> {
        let path = self.session_path(native_id)?;
        let lines = self.storage.read_lines(&path).await?;
        let mut usage = TokenUsage::default();
        for line in &lines {
            let entry: RawEntry = match serde_json::from_str(line) {
                Ok(e) => e,
                Err(_) => continue,
            };
            if let Some(msg) = &entry.message {
                if let Some(u) = &msg.usage {
                    usage.input_tokens += u.input_tokens.unwrap_or(0);
                    usage.output_tokens += u.output_tokens.unwrap_or(0);
                    usage.cache_read_tokens += u.cache_read_input_tokens.unwrap_or(0);
                    usage.cache_creation_tokens += u.cache_creation_input_tokens.unwrap_or(0);
                }
            }
        }
        Ok(usage)
    }

    async fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchHit>> {
        let root = self.projects_root();
        let q = query.to_lowercase();
        let mut hits = Vec::new();

        'outer: for dir_res in std::fs::read_dir(&root).into_iter().flatten() {
            let dir = match dir_res {
                Ok(d) => d.path(),
                Err(_) => continue,
            };
            if !dir.is_dir() {
                continue;
            }
            // 目录级读取失败（权限等）降级为跳过，不让全局搜索整体失败
            for file_res in std::fs::read_dir(&dir).into_iter().flatten() {
                let path = match file_res {
                    Ok(f) => f.path(),
                    Err(_) => continue,
                };
                if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                    continue;
                }
                let native_id = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_string();
                let lines = match self.storage.read_lines(&path).await {
                    Ok(l) => l,
                    Err(_) => continue,
                };
                for line in &lines {
                    if line.to_lowercase().contains(&q) {
                        hits.push(SearchHit {
                            message_id: String::new(),
                            session_id: native_id.clone(),
                            snippet: line.chars().take(200).collect(),
                        });
                        if hits.len() >= limit {
                            break 'outer;
                        }
                    }
                }
            }
        }
        Ok(hits)
    }

    fn session_file_path(&self, native_id: &str) -> Result<PathBuf> {
        self.session_path(native_id)
    }

    fn sidecar_path(&self, native_id: &str) -> Result<PathBuf> {
        let jsonl = self.session_path(native_id)?;
        Ok(jsonl.with_extension("clio.json"))
    }

    async fn fork(&self, native_id: &str) -> Result<String> {
        // 复制 JSONL 为新 uuid —— Claude resume 时会把新消息写入 fork 后的文件
        let src = self.session_path(native_id)?;
        let new_id = uuid_v4();
        let dst = src.with_file_name(format!("{}.jsonl", new_id));
        let bytes = self.storage.read_file(&src).await?;
        self.storage.write_file(&dst, &bytes).await?;
        Ok(new_id)
    }

    fn resume_command(&self, native_id: &str) -> Option<String> {
        Some(format!("claude --resume {}", native_id))
    }
}

impl ClaudeAdapter {
    async fn read_summary(&self, path: &std::path::Path) -> Result<Session> {
        let meta = self.storage.file_meta(path).await?;
        let native_id = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        let lines = self.storage.read_lines(path).await?;

        let mut cwd = String::new();
        let mut git_branch: Option<String> = None;
        let mut first_prompt: Option<String> = None;
        let mut created_at: u64 = 0;
        let mut is_human_initiated = false;

        for line in &lines {
            let entry: RawEntry = match serde_json::from_str(line) {
                Ok(e) => e,
                Err(_) => continue,
            };
            if cwd.is_empty() {
                if let Some(c) = &entry.cwd {
                    cwd = c.clone();
                }
            }
            if git_branch.is_none() {
                git_branch = entry.git_branch.clone();
            }
            if created_at == 0 {
                created_at = parse_ts(&entry.timestamp);
            }
            if first_prompt.is_none() {
                if let Some(msg) = &entry.message {
                    if msg.role.as_deref() == Some("user") {
                        if let Some(c) = &msg.content {
                            let text = extract_text(c);
                            if !text.is_empty()
                                && !text.starts_with("⟪")
                                && !text.contains("tool_result")
                            {
                                first_prompt = Some(text.chars().take(200).collect());
                            }
                        }
                    }
                }
            }
            // 人类发起判定：promptSource == "typed"（终端输入）或 origin.kind == "human"。
            // SDK/子代理/API 会话没有这两个标记 —— 首条 user 文本不再作为兜底信号，
            // 因为子代理会话同样含 user 角色文本，兜底会把所有会话都判成人类发起。
            if let Some(ps) = &entry.prompt_source {
                if ps == "typed" || ps == "user" {
                    is_human_initiated = true;
                }
            }
            if entry.origin.as_ref().and_then(|o| o.kind.as_deref()) == Some("human") {
                is_human_initiated = true;
            }
        }

        // cwd 缺失时从父目录名推导（目录名是 cwd 的编码形式）
        if cwd.is_empty() {
            if let Some(parent) = path.parent() {
                if let Some(dir_name) = parent.file_name().and_then(|n| n.to_str()) {
                    cwd = decode_cwd_dir(dir_name);
                }
            }
        }

        let (archived, tags, custom_title) =
            self.read_sidecar_meta(&native_id).await.unwrap_or_default();

        let mut extra = HashMap::new();
        if let Some(branch) = &git_branch {
            extra.insert("gitBranch".to_string(), serde_json::json!(branch));
        }

        Ok(Session {
            id: format!("claude:{}", native_id),
            source: "claude".to_string(),
            native_id: native_id.clone(),
            cwd,
            first_prompt,
            last_modified: meta.modified_ms,
            created_at: if created_at == 0 {
                meta.modified_ms
            } else {
                created_at
            },
            archived,
            tags,
            custom_title,
            file_size: meta.size,
            is_human_initiated,
            extra,
        })
    }

    async fn read_sidecar_meta(
        &self,
        native_id: &str,
    ) -> Result<(bool, Vec<String>, Option<String>)> {
        let path = self.sidecar_path(native_id)?;
        if !self.storage.exists(&path).await {
            return Ok((false, vec![], None));
        }
        let bytes = self.storage.read_file(&path).await?;
        let v: serde_json::Value = serde_json::from_slice(&bytes)?;
        let archived = v.get("archived").and_then(|a| a.as_bool()).unwrap_or(false);
        let tags = v
            .get("tags")
            .and_then(|t| t.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|t| t.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        let custom_title = v
            .get("customTitle")
            .and_then(|t| t.as_str())
            .map(|s| s.to_string());
        Ok((archived, tags, custom_title))
    }
}

/// Claude projects 子目录名 → cwd（编码规则：路径分隔符与特殊字符替换为 '-'）
fn decode_cwd_dir(dir_name: &str) -> String {
    // 简单启发式：Windows 盘符形如 "D--workspaces-sesward"
    // 无法无损还原（'-' 既可能来自分隔符也可能是原字符），
    // 读 summary 行里的 cwd 字段是准确来源，这里只做兜底展示。
    dir_name.to_string()
}

/// 简易 UUID v4（不引入 uuid crate；fork 场景足够）
fn uuid_v4() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let pid = std::process::id() as u64;
    let x = ms ^ (pid << 32) ^ rand_seed();
    format!(
        "{:016x}{:016x}",
        x,
        x.rotate_left(29) ^ 0x9e37_79b9_7f4a_7c15
    )
}

fn rand_seed() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0)
}
