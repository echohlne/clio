// session.rs — JSONL 会话读取 + 目录扫描
//
// Claude Code 把每个会话存为 JSONL 文件：
//   %USERPROFILE%\.claude\projects\<dir>\<sessionId>.jsonl
//
// 每行是一个 JSON 对象，格式参考 claude-code SDK MessageParam。

use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

use anyhow::Result;
use serde::{Deserialize, Serialize};
use walkdir::WalkDir;

// ── 对外 DTO ──────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub session_id: String,
    pub cwd: String,
    pub summary: Option<String>,
    pub first_prompt: Option<String>,
    pub custom_title: Option<String>,
    pub tags: Vec<String>,
    pub git_branch: Option<String>,
    pub last_modified: u64,   // Unix ms
    pub created_at: u64,      // Unix ms
    pub archived: bool,
    pub file_size: u64,
    pub is_human_initiated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub uuid: String,
    pub session_id: String,
    #[serde(rename = "type")]
    pub msg_type: String,   // "user" | "assistant" | "system"
    pub content: String,
    pub parent_tool_use_id: Option<String>,
    pub timestamp: u64,
    pub origin: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePage {
    pub messages: Vec<Message>,
    pub cursor: Option<String>,
    pub has_more: bool,
    pub total_count: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_creation_tokens: u64,
}

// ── 内部 JSONL 结构 ───────────────────────────────────────────────────────────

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
    #[serde(rename = "cwd")]
    cwd: Option<String>,
    #[serde(rename = "gitBranch")]
    git_branch: Option<String>,
    #[serde(rename = "version")]
    version: Option<String>,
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

// ── 目录扫描 ──────────────────────────────────────────────────────────────────

/// 返回 claude projects 根目录
pub fn claude_projects_dir() -> PathBuf {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_else(|_| "C:/Users/admin".to_string());
    PathBuf::from(home).join(".claude").join("projects")
}

/// 扫描所有 .jsonl 文件，返回会话摘要列表（按 lastModified 降序）
pub fn list_sessions(include_archived: bool, search: Option<&str>) -> Result<Vec<SessionSummary>> {
    let root = claude_projects_dir();
    let mut sessions: Vec<SessionSummary> = Vec::new();

    for entry in WalkDir::new(&root).min_depth(2).max_depth(2).into_iter().flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        if let Ok(summary) = read_summary(path) {
            if !include_archived && summary.archived {
                continue;
            }
            if let Some(q) = search {
                let q = q.to_lowercase();
                let haystack = format!(
                    "{} {} {} {}",
                    summary.cwd,
                    summary.summary.as_deref().unwrap_or(""),
                    summary.first_prompt.as_deref().unwrap_or(""),
                    summary.custom_title.as_deref().unwrap_or(""),
                ).to_lowercase();
                if !haystack.contains(&q) {
                    continue;
                }
            }
            sessions.push(summary);
        }
    }

    sessions.sort_by(|a, b| b.last_modified.cmp(&a.last_modified));
    Ok(sessions)
}

/// 读取单个 JSONL 文件，构建 SessionSummary（扫描全文）
pub fn read_summary(path: &Path) -> Result<SessionSummary> {
    let meta = fs::metadata(path)?;
    let file_size = meta.len();
    let last_modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    let session_id = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();

    let file = File::open(path)?;
    let reader = BufReader::new(file);

    let mut cwd = String::new();
    let mut git_branch: Option<String> = None;
    let mut first_prompt: Option<String> = None;
    let mut created_at: u64 = 0;
    let mut is_human_initiated = false;
    let mut archived = false;
    let mut custom_title: Option<String> = None;
    let mut tags: Vec<String> = Vec::new();

    for line in reader.lines() {
        let line = line?;
        if line.trim().is_empty() { continue; }
        let entry: RawEntry = match serde_json::from_str(&line) {
            Ok(e) => e,
            Err(_) => continue,
        };

        // 从 summary 行读 cwd / gitBranch / created_at
        if entry.entry_type.as_deref() == Some("summary") {
            if let Some(c) = &entry.cwd {
                if cwd.is_empty() { cwd = c.clone(); }
            }
            if entry.git_branch.is_some() {
                git_branch = entry.git_branch.clone();
            }
            if created_at == 0 {
                created_at = parse_ts(&entry.timestamp);
            }
        }

        // 第一条 user 消息 → first_prompt + is_human_initiated
        if first_prompt.is_none() {
            if let Some(msg) = &entry.message {
                if msg.role.as_deref() == Some("user") {
                    if let Some(content) = &msg.content {
                        let text = extract_text(content);
                        if !text.is_empty() {
                            first_prompt = Some(text.chars().take(200).collect());
                            // promptSource 判断 — 简单判断：非 tool_result 的 user 消息视为人类发起
                            is_human_initiated = true;
                        }
                    }
                }
            }
        }
    }

    // 如果没读到 cwd，尝试从路径推导
    if cwd.is_empty() {
        if let Some(parent) = path.parent() {
            if let Some(dir_name) = parent.file_name().and_then(|n| n.to_str()) {
                // 目录名是 URL-encoded 的 cwd（以 - 分隔替换 /）
                cwd = dir_name.replace('-', "/");
            }
        }
    }

    Ok(SessionSummary {
        session_id,
        cwd,
        summary: None,
        first_prompt,
        custom_title,
        tags,
        git_branch,
        last_modified,
        created_at: if created_at == 0 { last_modified } else { created_at },
        archived,
        file_size,
        is_human_initiated,
    })
}

// ── 消息读取 ──────────────────────────────────────────────────────────────────

/// 分页读取消息（offset 游标，从头扫描）
pub fn get_messages(session_id: &str, offset: usize, page_size: usize) -> Result<MessagePage> {
    let path = find_session_path(session_id)?;
    let file = File::open(&path)?;
    let reader = BufReader::new(file);

    let all: Vec<Message> = collect_messages(reader, session_id);
    let total = all.len();
    let slice: Vec<Message> = all.into_iter().skip(offset).take(page_size).collect();
    let has_more = offset + slice.len() < total;

    Ok(MessagePage {
        cursor: if has_more { Some(encode_cursor(offset + slice.len())) } else { None },
        has_more,
        total_count: Some(total),
        messages: slice,
    })
}

/// 从文件末尾反向读最新 N 条消息（O(N) 扫描，简单实现）
pub fn get_last_messages(session_id: &str, count: usize) -> Result<MessagePage> {
    let path = find_session_path(session_id)?;
    let file = File::open(&path)?;
    let reader = BufReader::new(file);

    let all: Vec<Message> = collect_messages(reader, session_id);
    let total = all.len();
    let start = if total > count { total - count } else { 0 };
    let has_more = start > 0;
    let messages: Vec<Message> = all.into_iter().skip(start).collect();

    Ok(MessagePage {
        cursor: None,
        has_more,
        total_count: Some(total),
        messages,
    })
}

/// 扫描 JSONL，返回 token 累加用量
pub fn get_usage(session_id: &str) -> Result<TokenUsage> {
    let path = find_session_path(session_id)?;
    let file = File::open(&path)?;
    let reader = BufReader::new(file);

    let mut usage = TokenUsage {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
    };

    for line in reader.lines() {
        let line = line?;
        if line.trim().is_empty() { continue; }
        let entry: RawEntry = match serde_json::from_str(&line) {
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

// ── 辅助函数 ──────────────────────────────────────────────────────────────────

fn find_session_path(session_id: &str) -> Result<PathBuf> {
    let root = claude_projects_dir();
    for entry in WalkDir::new(&root).min_depth(2).max_depth(2).into_iter().flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("jsonl") {
            if path.file_stem().and_then(|s| s.to_str()) == Some(session_id) {
                return Ok(path.to_path_buf());
            }
        }
    }
    Err(anyhow::anyhow!("session not found: {}", session_id))
}

fn collect_messages(reader: BufReader<File>, session_id: &str) -> Vec<Message> {
    let mut messages: Vec<Message> = Vec::new();
    for line in reader.lines() {
        let line = match line { Ok(l) => l, Err(_) => continue };
        if line.trim().is_empty() { continue; }
        let entry: RawEntry = match serde_json::from_str(&line) {
            Ok(e) => e,
            Err(_) => continue,
        };
        if let Some(msg) = &entry.message {
            let role = msg.role.as_deref().unwrap_or("system");
            let msg_type = match role {
                "user" => "user",
                "assistant" => "assistant",
                _ => "system",
            };
            let content = msg.content.as_ref()
                .map(|c| extract_text(c))
                .unwrap_or_default();
            if content.is_empty() { continue; }

            messages.push(Message {
                uuid: entry.uuid.clone().unwrap_or_else(|| format!("auto-{}", messages.len())),
                session_id: entry.session_id.clone().unwrap_or_else(|| session_id.to_string()),
                msg_type: msg_type.to_string(),
                content,
                parent_tool_use_id: entry.parent_tool_use_id.clone(),
                timestamp: parse_ts(&entry.timestamp),
                origin: None,
            });
        }
    }
    messages
}

fn extract_text(content: &serde_json::Value) -> String {
    match content {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Array(arr) => {
            arr.iter()
                .filter_map(|item| {
                    if item.get("type").and_then(|t| t.as_str()) == Some("text") {
                        item.get("text").and_then(|t| t.as_str()).map(|s| s.to_string())
                    } else {
                        None
                    }
                })
                .collect::<Vec<_>>()
                .join("")
        }
        _ => String::new(),
    }
}

fn parse_ts(v: &Option<serde_json::Value>) -> u64 {
    match v {
        Some(serde_json::Value::Number(n)) => n.as_f64().map(|f| f as u64).unwrap_or(0),
        Some(serde_json::Value::String(_s)) => {
            // TODO: proper ISO 8601 parse
            0
        }
        _ => 0,
    }
}


/// 全文搜索（扫描所有 JSONL 文件，返回命中片段）
pub fn search(query: &str, limit: usize) -> Result<Vec<crate::commands::SearchHit>> {
    let root = claude_projects_dir();
    let q = query.to_lowercase();
    let mut hits: Vec<crate::commands::SearchHit> = Vec::new();

    'outer: for entry in WalkDir::new(&root).min_depth(2).max_depth(2).into_iter().flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        let session_id = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        let file = match File::open(path) { Ok(f) => f, Err(_) => continue };
        let reader = BufReader::new(file);
        for line in reader.lines() {
            let line = match line { Ok(l) => l, Err(_) => continue };
            let lower = line.to_lowercase();
            if lower.contains(&q) {
                let snippet: String = line.chars().take(200).collect();
                hits.push(crate::commands::SearchHit {
                    message_id: String::new(),
                    session_id: session_id.clone(),
                    snippet,
                });
                if hits.len() >= limit { break 'outer; }
            }
        }
    }
    Ok(hits)
}

fn encode_cursor(offset: usize) -> String {
    use std::io::Write;
    let json = format!("{{\"offset\":{}}}", offset);
    base64_encode(json.as_bytes())
}

fn base64_encode(input: &[u8]) -> String {
    // 简单 base64（不依赖额外 crate）
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = if chunk.len() > 1 { chunk[1] as usize } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as usize } else { 0 };
        out.push(CHARS[(b0 >> 2)] as char);
        out.push(CHARS[((b0 & 3) << 4) | (b1 >> 4)] as char);
        out.push(if chunk.len() > 1 { CHARS[((b1 & 0xf) << 2) | (b2 >> 6)] as char } else { '=' });
        out.push(if chunk.len() > 2 { CHARS[b2 & 0x3f] as char } else { '=' });
    }
    out
}
