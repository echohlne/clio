// claude.rs — Claude Code 适配器（Layer 3）
//
// 读取 Claude Code 写入的 JSONL 会话文件：
//   <home>/.claude/projects/<cwd-encoded>/<sessionId>.jsonl
//
// 实现 SessionStore trait，把 Claude 私有格式翻译成统一 core::model。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result};
use async_trait::async_trait;
use serde::Deserialize;

use crate::core::model::*;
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
        let root = self.projects_root();
        // 遍历所有子目录查找 <native_id>.jsonl
        for dir_entry in std::fs::read_dir(&root)
            .with_context(|| format!("read_dir {}", root.display()))?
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
    #[serde(rename = "sessionId")]
    session_id: Option<String>,
    #[serde(rename = "parentToolUseId")]
    parent_tool_use_id: Option<String>,
    timestamp: Option<serde_json::Value>,
    message: Option<RawMessage>,
    cwd: Option<String>,
    #[serde(rename = "gitBranch")]
    git_branch: Option<String>,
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
        _ => 0,
    }
}

fn extract_text(content: &serde_json::Value) -> String {
    match content {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Array(arr) => arr
            .iter()
            .filter_map(|item| {
                if item.get("type").and_then(|t| t.as_str()) == Some("text") {
                    item.get("text").and_then(|t| t.as_str()).map(|s| s.to_string())
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

fn parse_content(content: &serde_json::Value) -> MessageContent {
    match content {
        serde_json::Value::String(s) => MessageContent::Text(s.clone()),
        serde_json::Value::Array(arr) => {
            let blocks: Vec<ContentBlock> = arr
                .iter()
                .filter_map(|item| {
                    let block_type = item
                        .get("type")
                        .and_then(|t| t.as_str())
                        .unwrap_or("text")
                        .to_string();
                    match block_type.as_str() {
                        "text" => Some(ContentBlock {
                            block_type,
                            text: item.get("text").and_then(|t| t.as_str()).map(|s| s.to_string()),
                            tool_name: None,
                            payload: None,
                        }),
                        "tool_use" => Some(ContentBlock {
                            block_type,
                            text: None,
                            tool_name: item.get("name").and_then(|n| n.as_str()).map(|s| s.to_string()),
                            payload: item.get("input").cloned(),
                        }),
                        "tool_result" => Some(ContentBlock {
                            block_type,
                            text: item.get("content").and_then(|c| c.as_str()).map(|s| s.to_string()),
                            tool_name: None,
                            payload: item.get("content").cloned(),
                        }),
                        _ => None,
                    }
                })
                .collect();
            if blocks.is_empty() {
                MessageContent::Text(String::new())
            } else {
                MessageContent::Blocks(blocks)
            }
        }
        _ => MessageContent::Text(String::new()),
    }
}

fn encode_cursor(offset: usize) -> String {
    use base64::Engine;
    let json = format!("{{\"offset\":{}}}", offset);
    base64::engine::general_purpose::STANDARD.encode(json.as_bytes())
}

fn decode_cursor(cursor: &str) -> Option<usize> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(cursor).ok()?;
    let json: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    json.get("offset").and_then(|o| o.as_u64()).map(|n| n as usize)
}

fn parse_messages(lines: &[String], session_id: &str) -> Vec<Message> {
    let mut messages = Vec::new();
    for line in lines {
        let line = line.trim();
        if line.is_empty() { continue; }
        let entry: RawEntry = match serde_json::from_str(line) {
            Ok(e) => e,
            Err(_) => continue,
        };
        if let Some(msg) = &entry.message {
            let role = match msg.role.as_deref() {
                Some("user") => Role::User,
                Some("assistant") => Role::Assistant,
                _ => Role::System,
            };
            let content = match &msg.content {
                Some(c) => parse_content(c),
                None => continue,
            };
            // 跳过空消息
            let is_empty = matches!(&content, MessageContent::Text(t) if t.is_empty());
            if is_empty { continue; }

            let mut extra = HashMap::new();
            if let Some(u) = &msg.usage {
                extra.insert("tokenUsage".to_string(), serde_json::json!({
                    "inputTokens": u.input_tokens,
                    "outputTokens": u.output_tokens,
                    "cacheReadTokens": u.cache_read_input_tokens,
                    "cacheCreationTokens": u.cache_creation_input_tokens,
                }));
            }

            messages.push(Message {
                id: entry.uuid.clone().unwrap_or_else(|| format!("auto-{}", messages.len())),
                session_id: entry.session_id.clone().unwrap_or_else(|| session_id.to_string()),
                role,
                content,
                timestamp: parse_ts(&entry.timestamp),
                parent_tool_use_id: entry.parent_tool_use_id.clone(),
                origin: None,
                extra,
            });
        }
    }
    messages
}

// ── SessionStore 实现 ────────────────────────────────────────────────────────

#[async_trait]
impl SessionStore for ClaudeAdapter {
    fn source(&self) -> &'static str { "claude" }

    async fn list_sessions(&self, opts: &ListOpts) -> Result<Vec<Session>> {
        let root = self.projects_root();
        let mut sessions = Vec::new();

        for dir_res in std::fs::read_dir(&root)
            .with_context(|| format!("read_dir {}", root.display()))?
        {
            let dir = dir_res?.path();
            if !dir.is_dir() { continue; }
            for file_res in std::fs::read_dir(&dir)? {
                let path = file_res?.path();
                if path.extension().and_then(|e| e.to_str()) != Some("jsonl") { continue; }

                if let Ok(session) = self.read_summary(&path).await {
                    if !opts.include_archived && session.archived { continue; }
                    if opts.human_only && !session.is_human_initiated { continue; }
                    if let Some(q) = &opts.search {
                        let q = q.to_lowercase();
                        let hay = format!(
                            "{} {} {} {}",
                            session.cwd,
                            session.first_prompt.as_deref().unwrap_or(""),
                            session.custom_title.as_deref().unwrap_or(""),
                            session.tags.join(" "),
                        ).to_lowercase();
                        if !hay.contains(&q) { continue; }
                    }
                    sessions.push(session);
                }
            }
        }

        sessions.sort_by(|a, b| b.last_modified.cmp(&a.last_modified));
        Ok(sessions)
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
            cursor: if has_more { Some(encode_cursor(offset + slice.len())) } else { None },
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
        let start = if total > count { total - count } else { 0 };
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
                Ok(e) => e, Err(_) => continue,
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

        'outer: for dir_res in std::fs::read_dir(&root)? {
            let dir = dir_res?.path();
            if !dir.is_dir() { continue; }
            for file_res in std::fs::read_dir(&dir)? {
                let path = file_res?.path();
                if path.extension().and_then(|e| e.to_str()) != Some("jsonl") { continue; }
                let session_id = path.file_stem()
                    .and_then(|s| s.to_str()).unwrap_or("").to_string();
                let lines = match self.storage.read_lines(&path).await {
                    Ok(l) => l, Err(_) => continue,
                };
                for line in &lines {
                    if line.to_lowercase().contains(&q) {
                        hits.push(SearchHit {
                            message_id: String::new(),
                            session_id: session_id.clone(),
                            snippet: line.chars().take(200).collect(),
                        });
                        if hits.len() >= limit { break 'outer; }
                    }
                }
            }
        }
        Ok(hits)
    }

    fn sidecar_path(&self, native_id: &str) -> Result<PathBuf> {
        // 找到 JSONL 所在目录，sidecar 放在同目录
        let jsonl = self.session_path(native_id)?;
        Ok(jsonl.with_extension("clio.json"))
    }

    fn resume_command(&self, native_id: &str) -> Option<String> {
        Some(format!("claude --resume {}", native_id))
    }
}

impl ClaudeAdapter {
    async fn read_summary(&self, path: &Path) -> Result<Session> {
        let meta = self.storage.file_meta(path).await?;
        let native_id = path.file_stem()
            .and_then(|s| s.to_str()).unwrap_or("").to_string();
        let lines = self.storage.read_lines(path).await?;

        let mut cwd = String::new();
        let mut git_branch: Option<String> = None;
        let mut first_prompt: Option<String> = None;
        let mut created_at: u64 = 0;
        let mut is_human_initiated = false;

        for line in &lines {
            let entry: RawEntry = match serde_json::from_str(line) {
                Ok(e) => e, Err(_) => continue,
            };
            if entry.entry_type.as_deref() == Some("summary") {
                if cwd.is_empty() { cwd = entry.cwd.clone().unwrap_or_default(); }
                if git_branch.is_none() { git_branch = entry.git_branch.clone(); }
                if created_at == 0 { created_at = parse_ts(&entry.timestamp); }
            }
            if first_prompt.is_none() {
                if let Some(msg) = &entry.message {
                    if msg.role.as_deref() == Some("user") {
                        if let Some(c) = &msg.content {
                            let text = extract_text(c);
                            if !text.is_empty() {
                                first_prompt = Some(text.chars().take(200).collect());
                                is_human_initiated = true;
                            }
                        }
                    }
                }
            }
        }

        // 读 sidecar 元数据（如存在）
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
            created_at: if created_at == 0 { meta.modified_ms } else { created_at },
            archived,
            tags,
            custom_title,
            file_size: meta.size,
            is_human_initiated,
            extra,
        })
    }

    async fn read_sidecar_meta(&self, native_id: &str) -> Result<(bool, Vec<String>, Option<String>)> {
        let path = self.sidecar_path(native_id)?;
        if !self.storage.exists(&path).await { return Ok((false, vec![], None)); }
        let bytes = self.storage.read_file(&path).await?;
        let v: serde_json::Value = serde_json::from_slice(&bytes)?;
        let archived = v.get("archived").and_then(|a| a.as_bool()).unwrap_or(false);
        let tags = v.get("tags").and_then(|t| t.as_array())
            .map(|arr| arr.iter().filter_map(|t| t.as_str().map(|s| s.to_string())).collect())
            .unwrap_or_default();
        let custom_title = v.get("customTitle").and_then(|t| t.as_str()).map(|s| s.to_string());
        Ok((archived, tags, custom_title))
    }
}
