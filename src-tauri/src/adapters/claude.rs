// claude.rs — Claude Code 适配器（Layer 3/4）
//
// 读取 Claude Code 写入的 JSONL 会话文件：
//   <home>/.claude/projects/<cwd-encoded>/<sessionId>.jsonl
//
// 实现 SessionStore trait，把 Claude 私有格式翻译成统一 core::model。
// 工具调用块编码为 ⟪tool:Name⟫{json}⟪/tool⟫、工具结果块编码为 ⟪result⟫{json}⟪/result⟫
// （与渲染层 classifyMessage 约定一致）。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result};
use async_trait::async_trait;
use chrono;
use serde::Deserialize;

use crate::core::model::{
    Message, MessagePage, SearchHit, Session, TokenUsage, ToolCallInfo, ToolResultInfo,
};
use crate::core::store::{ListOpts, SessionStore};
use crate::storage::Storage;

/// 消息缓存最多保留几份会话（LRU）——调用树加载子代理文件也走同一缓存，
/// 容量太小（2）时父会话与子代理互相驱逐；8 能容纳一个带多个子代理的会话
const MESSAGE_CACHE_CAP: usize = 8;
/// 摘要 / 用量缓存条目上限（会话文件被删后条目不会自动消失，需要封顶）
const SUMMARY_CACHE_CAP: usize = 512;
const USAGE_CACHE_CAP: usize = 512;

struct CachedSummary {
    size: u64,
    modified_ms: u64,
    /// sidecar 的 (大小, mtime)：改名/打标签只动 sidecar，不看它会读到旧标题
    sidecar_sig: (u64, u64),
    session: Session,
}

struct CachedMessages {
    path: PathBuf,
    modified_ms: u64,
    /// 已解析到文件第几个字节（只算到最后一个完整换行）
    consumed: u64,
    fingerprint: u64,
    messages: Vec<Message>,
    seen_api_ids: HashSet<String>,
}

struct CachedUsage {
    size: u64,
    modified_ms: u64,
    usage: TokenUsage,
}

pub struct ClaudeAdapter {
    storage: Arc<dyn Storage>,
    /// 会话摘要缓存：列表每 3 秒刷新一次，不能每次都整份重解析 JSONL
    /// （Arc 包一层，解析要放到阻塞线程池里跑，闭包需要拿走缓存句柄）
    summary_cache: Arc<Mutex<HashMap<PathBuf, CachedSummary>>>,
    /// 消息缓存（增量追加）：只解析文件新增的部分
    message_cache: Arc<Mutex<Vec<CachedMessages>>>,
    usage_cache: Arc<Mutex<HashMap<PathBuf, CachedUsage>>>,
}

impl ClaudeAdapter {
    pub fn new(storage: Arc<dyn Storage>) -> Self {
        Self {
            storage,
            summary_cache: Arc::new(Mutex::new(HashMap::new())),
            message_cache: Arc::new(Mutex::new(Vec::new())),
            usage_cache: Arc::new(Mutex::new(HashMap::new())),
        }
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
    /// 子代理调用结束时 Claude 写入的富结果（内含 agentId，指向 agent-<agentId>.jsonl）
    #[serde(rename = "toolUseResult")]
    tool_use_result: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
struct RawOrigin {
    kind: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawMessage {
    /// API 消息 id（msg_...）。同一条 API 消息会拆成多行写入，usage 相同 ——
    /// token 统计必须按它去重，否则会重复累加
    id: Option<String>,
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

/// 标记字符。正文 / 载荷里出现 `⟪` 时，解析阶段统一插入零宽空格转义：
/// 会话文本无法伪造工具块，真实块的载荷也不会被伪造的闭合标记截断
/// （渲染层的配对正则认不出转义后的开标记）。
const MARKER_OPEN: char = '⟪';
const MARKER_CLOSE: char = '⟫';
const MARKER_ESCAPE: char = '\u{200B}';

fn escape_markers(s: &str) -> String {
    if !s.contains(MARKER_OPEN) {
        return s.to_string();
    }
    s.replace(MARKER_OPEN, &format!("{}{}", MARKER_OPEN, MARKER_ESCAPE))
}

fn unescape_markers(s: &str) -> String {
    if !s.contains(MARKER_ESCAPE) {
        return s.to_string();
    }
    s.replace(
        &format!("{}{}", MARKER_OPEN, MARKER_ESCAPE),
        &MARKER_OPEN.to_string(),
    )
}

/// 工具名会直接拼进 `⟪tool:Name⟫`：`⟫` 会截断标记，`⟪` 会被当成嵌套开标记
fn sanitize_tool_name(name: &str) -> String {
    escape_markers(&name.replace(MARKER_CLOSE, "⟩"))
}

/// 剥掉 Claude Code「中途插话」的包装文本，只留用户真实输入。
/// 用户在模型执行中途发的消息，Claude Code 写入 JSONL 时会带上英文包装：
///   The user sent a new message while you were working:
///   <真实输入>
///
///   This is how Claude Code surfaces messages …
/// 只有正文以 header 开头才剥（避免误杀引用这段格式的普通提问）；
/// footer 之后若还有用户自己的补充文字，一并保留。
fn strip_interrupt_wrapper(s: &str) -> String {
    const HEADER: &str = "The user sent a new message while you were working:\n";
    const FOOTER_TAG: &str = "\n\nThis is how Claude Code surfaces messages";
    let Some(rest) = s.strip_prefix(HEADER) else {
        return s.to_string();
    };
    // 真实输入到 footer 为止；footer 段落整体丢弃（到下一个空行边界）
    match rest.find(FOOTER_TAG) {
        Some(i) => {
            let user_part = &rest[..i];
            // footer 之后可能还有用户在包装格式外的补充，取 footer 段落结束（空行）之后的内容
            let after_footer = &rest[i + FOOTER_TAG.len()..];
            let tail = match after_footer.find("\n\n") {
                Some(j) => after_footer[j + 2..].trim(),
                None => "",
            };
            if tail.is_empty() {
                user_part.trim_end().to_string()
            } else {
                format!("{}\n\n{}", user_part.trim_end(), tail)
            }
        }
        // 有 header 但没找到 footer：只去掉 header 行，其余原样保留
        None => rest.to_string(),
    }
}

/// 识别系统注入的「工具被打断」通知（list:text 单块）。
/// Claude Code 在工具调用被用户取消时，content 是一个单 text 块，
/// 文本形如 "[Requête interrompue …]" / "[Request interrupted …]"，
/// 应当视为系统注入而非用户输入。
/// 只有完全命中已知通知格式才丢弃：宽松的「含 interrupt」会把
/// "[帮我看看 interrupt 相关的 bug]" 这类真实用户输入整块误删（N-14）
fn is_interrupt_notice(s: &str) -> bool {
    let s = s.trim();
    if !(s.starts_with('[') && s.ends_with(']')) {
        return false;
    }
    const KNOWN_PREFIXES: [&str; 4] = [
        "[Request interrupted by user",
        "[Request interrupted",
        "[Requête interrompue par l'utilisateur",
        "[Requête interrompue",
    ];
    KNOWN_PREFIXES.iter().any(|p| s.starts_with(p)) && s.chars().count() <= 80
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
        serde_json::Value::String(s) => {
            // 字符串分支与数组分支对称处理插话包装与打断通知（N-14）
            let clean = strip_interrupt_wrapper(s);
            let text = if is_interrupt_notice(&clean) {
                String::new()
            } else {
                escape_markers(&clean)
            };
            (text, tool_calls, tool_results)
        }
        serde_json::Value::Array(arr) => {
            let mut out = String::new();
            for item in arr {
                let block_type = item.get("type").and_then(|t| t.as_str()).unwrap_or("");
                match block_type {
                    "text" => {
                        if let Some(t) = item.get("text").and_then(|t| t.as_str()) {
                            let clean = strip_interrupt_wrapper(t);
                            // 系统生成的「工具被打断」通知（list:text 单块）当作空内容处理
                            if !is_interrupt_notice(&clean) {
                                out.push_str(&escape_markers(&clean));
                            }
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
                        // 载荷序列化成文本后同样转义：入参 / 结果里出现 ⟪…⟫ 不会截断真实块
                        let payload_text = escape_markers(&payload.to_string());
                        if block_type == "tool_use" {
                            out.push_str(&format!(
                                "⟪tool:{}⟫{}⟪/tool⟫",
                                sanitize_tool_name(name),
                                payload_text
                            ));
                        } else {
                            // tool_result 单独编码为 ⟪result⟫：渲染层 classifyMessage 靠它识别
                            // 「纯工具结果」消息，避免把结果当成用户输入再画出工具徽标。
                            out.push_str(&format!("⟪result⟫{}⟪/result⟫", payload_text));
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
                    "thinking" => {
                        // 推理块编码为 ⟪think⟫…⟪/think⟫（完整模式渲染为可折叠块）
                        if let Some(t) = item.get("thinking").and_then(|t| t.as_str()) {
                            out.push_str(&format!("⟪think⟫{}⟪/think⟫", escape_markers(t)));
                        }
                    }
                    _ => { /* redacted_thinking 等其他块：跳过 */ }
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
        serde_json::Value::String(s) => strip_interrupt_wrapper(s),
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

/// 把 JSONL 行解析成统一消息。
/// `base_index` 用于增量解析时延续 fallback id 序号；`seen_api_ids` 跨批次保留，
/// 保证同一条 API 消息拆出的多行只统计一次 token。
fn parse_messages(
    lines: &[String],
    session_id: &str,
    base_index: usize,
    seen_api_ids: &mut HashSet<String>,
) -> Vec<Message> {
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
            // 同一条 API 消息会拆成多行（text 一行、tool_use 一行），各行 usage 完全相同；
            // 只在首次出现时计入，否则 token 用量会被重复累加（实测虚高约 40%）
            let first_seen = match &msg.id {
                Some(id) if !id.is_empty() => seen_api_ids.insert(id.clone()),
                _ => true,
            };
            if first_seen {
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
            }
            // 带 toolUseResult.agentId 的行 = 一次子代理调用结束；调用树靠它把
            // agent-<agentId>.jsonl 挂到对应的那次工具调用下。
            // 同时记录 toolUseResult 自带的 toolUseId：并行工具调用时一行会有多个
            // tool_result，只有这个 id 对应的才是该子代理自己的结果，
            // 不能把 agentId 广播给整行的所有结果（会导致子树重复挂载）
            if let Some(tur) = entry.tool_use_result.as_ref() {
                if let Some(agent_id) = tur.get("agentId").and_then(|v| v.as_str()) {
                    if !agent_id.is_empty() {
                        extra.insert("agentId".to_string(), serde_json::json!(agent_id));
                    }
                }
                if let Some(tuid) = tur.get("toolUseId").and_then(|v| v.as_str()) {
                    if !tuid.is_empty() {
                        extra.insert("agentToolUseId".to_string(), serde_json::json!(tuid));
                    }
                }
            }

            messages.push(Message {
                id: entry
                    .uuid
                    .clone()
                    .unwrap_or_else(|| format!("auto-{}", base_index + messages.len())),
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

// ── 文件读取 / 增量缓存 / 搜索辅助 ──────────────────────────────────────────

/// 从 offset 起读到文件末尾，只返回到最后一个换行为止的完整行。
/// 返回（行数组, 消耗的字节数）—— 末尾没写完的半行留到下次再读。
fn read_tail_lines(path: &Path, offset: u64) -> Result<(Vec<String>, usize)> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(path).with_context(|| format!("open {}", path.display()))?;
    if offset > 0 {
        f.seek(SeekFrom::Start(offset))
            .with_context(|| format!("seek {}", path.display()))?;
    }
    let mut buf = Vec::new();
    f.read_to_end(&mut buf)
        .with_context(|| format!("read {}", path.display()))?;
    let valid = match buf.iter().rposition(|b| *b == b'\n') {
        Some(i) => i + 1,
        None => 0,
    };
    let text = String::from_utf8_lossy(&buf[..valid]);
    Ok((text.lines().map(|s| s.to_string()).collect(), valid))
}

/// 已解析前缀的指纹：长度 + 首块 + 尾块 + 中间均匀采样的若干块。
/// 用来判断文件是否被重写（compaction 等），只在指纹一致时才敢走「只解析新增部分」。
/// 只哈希首尾 4KB 时，中间被原地重写（大小不变）检测不到，会读到脏缓存。
fn fingerprint(path: &Path, consumed: u64) -> Option<u64> {
    use std::hash::{Hash, Hasher};
    use std::io::{Read, Seek, SeekFrom};
    const BLOCK: u64 = 4096;
    const SAMPLES: u64 = 8;
    if consumed == 0 {
        return Some(0);
    }
    let mut f = std::fs::File::open(path).ok()?;
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    consumed.hash(&mut hasher);

    let mut offsets: Vec<u64> = vec![0];
    if consumed > BLOCK {
        let last = consumed - BLOCK;
        for i in 1..SAMPLES {
            offsets.push(last * i / SAMPLES);
        }
        offsets.push(last);
    }
    offsets.sort_unstable();
    offsets.dedup();

    let mut buf = vec![0u8; BLOCK as usize];
    for off in offsets {
        let len = BLOCK.min(consumed - off) as usize;
        f.seek(SeekFrom::Start(off)).ok()?;
        f.read_exact(&mut buf[..len]).ok()?;
        buf[..len].hash(&mut hasher);
    }
    Some(hasher.finish())
}

/// 识别 `⟪think⟫` / `⟪tool:Name⟫` / `⟪result⟫` 开标记，返回（标签名, 标记结束后的字节偏移）。
/// 裸 `⟪`、转义过的 `⟪`+ZWSP 都不是合法开标记，返回 None。
fn parse_open_tag(s: &str) -> Option<(&'static str, usize)> {
    if let Some(rest) = s.strip_prefix("⟪think⟫") {
        return Some(("think", s.len() - rest.len()));
    }
    if let Some(rest) = s.strip_prefix("⟪result⟫") {
        return Some(("result", s.len() - rest.len()));
    }
    if let Some(rest) = s.strip_prefix("⟪tool:") {
        let end = rest.find(MARKER_CLOSE)?;
        let name = &rest[..end];
        if name.is_empty() || name.contains(MARKER_OPEN) {
            return None;
        }
        return Some(("tool", s.len() - rest.len() + end + MARKER_CLOSE.len_utf8()));
    }
    None
}

/// 按配对标记扫描 content。`keep_blocks` = true 时块内容也进结果（搜索用），
/// false 时整块丢弃（只要正文）。未配对 / 非法的 `⟪` 原样保留，不再过度剥离。
fn scan_content(s: &str, keep_blocks: bool) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(start) = rest.find(MARKER_OPEN) {
        out.push_str(&rest[..start]);
        let after = &rest[start..];
        let Some((tag, body_at)) = parse_open_tag(after) else {
            out.push_str(&unescape_markers(&after[..MARKER_OPEN.len_utf8()]));
            rest = &after[MARKER_OPEN.len_utf8()..];
            continue;
        };
        let close = format!("⟪/{}⟫", tag);
        match after[body_at..].find(&close) {
            Some(rel) => {
                if keep_blocks {
                    out.push_str(&unescape_markers(&after[body_at..body_at + rel]));
                    out.push(' ');
                }
                rest = &after[body_at + rel + close.len()..];
            }
            None => {
                // 没有配对闭合：整段当正文，避免吞掉内容
                out.push_str(&unescape_markers(after));
                rest = "";
            }
        }
    }
    out.push_str(&unescape_markers(rest));
    out
}

/// 参与搜索的文本：正文 + 推理块 + 工具入参 / 结果的完整载荷 + 结构化摘要。
/// 只搜 120 字摘要时，工具输出里的报错、Write/Edit 正文、推理内容全都搜不到。
fn searchable_text(m: &Message) -> String {
    let mut hay = scan_content(&m.content, true);
    for c in &m.tool_calls {
        hay.push(' ');
        hay.push_str(&c.name);
        hay.push(' ');
        hay.push_str(&c.summary);
    }
    for r in &m.tool_results {
        hay.push(' ');
        hay.push_str(&r.summary);
    }
    hay
}

/// 命中则返回以命中点为中心的上下文片段（已折叠空白）
fn match_snippet(m: &Message, q: &str) -> Option<String> {
    if q.is_empty() {
        return None;
    }
    let hay = searchable_text(m);
    // 大小写折叠可能改变字符数（İ → i̇），所以建一张 lower 字节 → 原串字节的映射表，
    // 用它在原串上精确定位命中窗口（按字符数反推会漂移）
    let mut lower = String::with_capacity(hay.len());
    let mut map: Vec<usize> = Vec::with_capacity(hay.len() + 1);
    for (b, ch) in hay.char_indices() {
        for lc in ch.to_lowercase() {
            let mut buf = [0u8; 4];
            let s = lc.encode_utf8(&mut buf);
            lower.push_str(s);
            for _ in 0..s.len() {
                map.push(b);
            }
        }
    }
    map.push(hay.len());

    let pos = lower.find(q)?;
    let hit_start = map.get(pos).copied().unwrap_or(0);
    let hit_end = map
        .get(pos + q.len())
        .copied()
        .unwrap_or(hay.len())
        .max(hit_start);

    const CTX: usize = 50;
    let start_b = hay[..hit_start]
        .char_indices()
        .rev()
        .take(CTX)
        .last()
        .map(|(i, _)| i)
        .unwrap_or(0);
    let end_b = hay[hit_end..]
        .char_indices()
        .take(CTX)
        .last()
        .map(|(i, c)| hit_end + i + c.len_utf8())
        .unwrap_or(hay.len());

    let body: String = hay[start_b..end_b]
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut out = String::new();
    if start_b > 0 {
        out.push('…');
    }
    out.push_str(&body);
    if end_b < hay.len() {
        out.push('…');
    }
    Some(out)
}

/// 查询词含 JSON 转义字符时，原始行预筛会漏命中 —— 这类查询直接解析
fn needs_direct_parse(q: &str) -> bool {
    q.chars()
        .any(|c| c == '"' || c == '\\' || c == '\n' || c == '\r' || c == '\t' || (c as u32) < 0x20)
}

/// 子代理文件位置：旧布局 `<project>/agent-<id>.jsonl`，
/// 新布局 `<project>/<sessionId>/subagents/agent-<id>.jsonl`（实测新会话都是这种）。
fn agent_file_path(dir: &Path, session_id: &str, agent_id: &str) -> Option<PathBuf> {
    // agentId 来自文件内容，只允许安全字符，避免拼出目录穿越路径
    if agent_id.is_empty()
        || !agent_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return None;
    }
    let file = format!("agent-{}.jsonl", agent_id);
    let flat = dir.join(&file);
    if flat.exists() {
        return Some(flat);
    }
    let nested = dir.join(session_id).join("subagents").join(&file);
    if nested.exists() {
        return Some(nested);
    }
    None
}

fn find_sub(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

/// 字节级重写 `"sessionId"` 的值：保留原文件字节（非法 UTF-8 不会被 lossy 写坏），
/// 容忍任意空白写法，只替换值等于 old_id 的字段。
fn rewrite_session_id(bytes: &[u8], old_id: &str, new_id: &str) -> Vec<u8> {
    const KEY: &[u8] = b"\"sessionId\"";
    let old = old_id.as_bytes();
    let new = new_id.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        let Some(rel) = find_sub(&bytes[i..], KEY) else {
            out.extend_from_slice(&bytes[i..]);
            break;
        };
        let key_pos = i + rel;
        if key_pos > 0 && bytes[key_pos - 1] == b'\\' {
            // 出现在字符串值内部（引号被转义），原样输出
            out.extend_from_slice(&bytes[i..=key_pos]);
            i = key_pos + 1;
            continue;
        }
        out.extend_from_slice(&bytes[i..key_pos + KEY.len()]);
        let mut j = key_pos + KEY.len();
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            out.push(bytes[j]);
            j += 1;
        }
        if j >= bytes.len() || bytes[j] != b':' {
            i = j;
            continue;
        }
        out.push(b':');
        j += 1;
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            out.push(bytes[j]);
            j += 1;
        }
        if j >= bytes.len() || bytes[j] != b'"' {
            i = j;
            continue;
        }
        out.push(b'"'); // 值的起始引号（结尾引号留给下一轮拷贝）
        let val_start = j + 1;
        let mut k = val_start;
        while k < bytes.len() && bytes[k] != b'"' {
            if bytes[k] == b'\\' {
                k += 1;
            }
            k += 1;
        }
        let value = &bytes[val_start..k.min(bytes.len())];
        if value == old {
            out.extend_from_slice(new);
        } else {
            out.extend_from_slice(value);
        }
        i = k; // 结尾引号留给下一轮拷贝
    }
    out
}

/// 缓存封顶：先清掉文件已不存在的条目，仍超限就整体清空（重新解析比无限增长便宜）
fn trim_cache<V>(cache: &mut HashMap<PathBuf, V>, cap: usize) {
    if cache.len() <= cap {
        return;
    }
    cache.retain(|path, _| path.exists());
    if cache.len() > cap {
        cache.clear();
    }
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

        // ~/.claude/projects 不存在说明 Claude Code 未安装或未使用过，
        // 返回空列表而非错误（3.3：首次运行时显示友好空状态，不显示「加载失败」）
        if !root.exists() {
            return Ok(sessions);
        }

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
                // agent-*.jsonl 是子代理线程文件，不是独立会话（N-10）
                if path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .map(|n| n.starts_with("agent-"))
                    .unwrap_or(false)
                {
                    continue;
                }

                if let Ok(session) = self.read_summary_cached(&path).await {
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
        self.read_summary_cached(&path).await
    }

    async fn get_messages(
        &self,
        native_id: &str,
        cursor: Option<&str>,
        page_size: usize,
    ) -> Result<MessagePage> {
        let path = self.session_path(native_id)?;
        let cursor = cursor.map(|c| c.to_string());
        self.with_messages(&path, native_id, move |all| {
            let total = all.len();
            let offset = cursor
                .as_deref()
                .and_then(decode_cursor)
                .unwrap_or(0)
                .min(total);
            let end = offset.saturating_add(page_size).min(total);
            let has_more = end < total;
            MessagePage {
                messages: all[offset..end].to_vec(),
                cursor: if has_more {
                    Some(encode_cursor(end))
                } else {
                    None
                },
                has_more,
                total_count: Some(total),
                offset: Some(offset),
            }
        })
        .await
    }

    async fn get_last_messages(&self, native_id: &str, count: usize) -> Result<MessagePage> {
        let path = self.session_path(native_id)?;
        self.with_messages(&path, native_id, move |all| {
            let total = all.len();
            let start = total.saturating_sub(count);
            MessagePage {
                messages: all[start..].to_vec(),
                cursor: None,
                has_more: start > 0,
                total_count: Some(total),
                offset: Some(start),
            }
        })
        .await
    }

    async fn get_tree_messages(&self, native_id: &str, limit: usize) -> Result<MessagePage> {
        let path = self.session_path(native_id)?;
        let is_agent_file = path
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.starts_with("agent-"))
            .unwrap_or(false);

        let (mut window, start, total) = self
            .with_messages(&path, native_id, move |all| {
                let start = all.len().saturating_sub(limit);
                (all[start..].to_vec(), start, all.len())
            })
            .await?;

        if is_agent_file {
            // 子代理文件被单独打开：整段都是 sidechain，直接当普通会话渲染，
            // 否则调用树会把它们全过滤掉、显示成空树
            for m in window.iter_mut() {
                m.sidechain = false;
                m.parent_tool_use_id = None;
            }
            return Ok(MessagePage {
                messages: window,
                cursor: None,
                has_more: start > 0,
                total_count: Some(total),
                offset: Some(start),
            });
        }

        // 父会话：tool_result 行里的 toolUseResult.agentId → 对应那次工具调用的 id，
        // 把 agent-<agentId>.jsonl 的消息挂到该工具调用下（子代理线程嵌套）
        let mut links: Vec<(String, String)> = Vec::new();
        for m in &window {
            let Some(agent_id) = m.extra.get("agentId").and_then(|v| v.as_str()) else {
                continue;
            };
            if agent_id.is_empty() {
                continue;
            }
            // 精确配对：toolUseResult 自带 toolUseId 时只挂这一次调用；
            // 缺失时若该行只有一个 tool_result 也能安全配对。
            // 并行多结果且无 toolUseId 时宁可不建链（重复挂载比缺一挂更伤统计），
            // 由 links 去重兜底
            let pair_tuid: Option<&str> = m
                .extra
                .get("agentToolUseId")
                .and_then(|v| v.as_str())
                .filter(|t| !t.is_empty());
            match pair_tuid {
                Some(tuid) => {
                    if !links.iter().any(|(a, t)| a == agent_id && t == tuid) {
                        links.push((agent_id.to_string(), tuid.to_string()));
                    }
                }
                None => {
                    let non_empty: Vec<&str> = m
                        .tool_results
                        .iter()
                        .map(|r| r.tool_use_id.as_str())
                        .filter(|t| !t.is_empty())
                        .collect();
                    if non_empty.len() == 1 {
                        let tuid = non_empty[0];
                        if !links.iter().any(|(a, t)| a == agent_id && t == tuid) {
                            links.push((agent_id.to_string(), tuid.to_string()));
                        }
                    }
                }
            }
        }

        if let Some(dir) = path.parent().map(|p| p.to_path_buf()) {
            // 子代理消息用独立预算（最多 limit 条），避免父窗口已满时整体跳过
            const AGENT_MSG_CAP: usize = 10_000;
            let agent_cap = limit.min(AGENT_MSG_CAP);
            let mut agent_total: usize = 0;
            let mut truncated_agents = false;
            for (agent_id, tool_use_id) in links {
                if agent_total >= agent_cap {
                    truncated_agents = true;
                    break;
                }
                let Some(agent_path) = agent_file_path(&dir, native_id, &agent_id) else {
                    continue;
                };
                let agent_sid = format!("agent-{}", agent_id);
                let Ok(agent_msgs) = self
                    .with_messages(&agent_path, &agent_sid, |all| all.to_vec())
                    .await
                else {
                    continue;
                };
                for mut m in agent_msgs {
                    if agent_total >= agent_cap {
                        truncated_agents = true;
                        break;
                    }
                    m.sidechain = true;
                    m.parent_tool_use_id = Some(tool_use_id.clone());
                    window.push(m);
                    agent_total += 1;
                }
            }
            if truncated_agents {
                // 前端可通过 has_more 感知截断，调用树界面可据此显示提示
                // （此处复用 has_more 语义；未来可单独加 truncated_agents 字段）
                return Ok(MessagePage {
                    messages: window,
                    cursor: None,
                    has_more: true,
                    total_count: Some(total),
                    offset: Some(start),
                });
            }
        }

        Ok(MessagePage {
            messages: window,
            cursor: None,
            has_more: start > 0,
            total_count: Some(total),
            offset: Some(start),
        })
    }

    async fn get_usage(&self, native_id: &str) -> Result<TokenUsage> {
        let path = self.session_path(native_id)?;
        let meta = self.storage.file_meta(&path).await?;
        {
            let cache = self.usage_cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(hit) = cache.get(&path) {
                if hit.size == meta.size && hit.modified_ms == meta.modified_ms {
                    return Ok(hit.usage.clone());
                }
            }
        }
        let lines = self.storage.read_lines(&path).await?;
        let mut seen: HashSet<String> = HashSet::new();
        let mut usage = TokenUsage::default();
        for line in &lines {
            let entry: RawEntry = match serde_json::from_str(line) {
                Ok(e) => e,
                Err(_) => continue,
            };
            if let Some(msg) = &entry.message {
                if let Some(u) = &msg.usage {
                    // 同一条 API 消息拆成多行写入且 usage 相同，按 message.id 去重
                    if let Some(id) = &msg.id {
                        if !id.is_empty() && !seen.insert(id.clone()) {
                            continue;
                        }
                    }
                    usage.input_tokens += u.input_tokens.unwrap_or(0);
                    usage.output_tokens += u.output_tokens.unwrap_or(0);
                    usage.cache_read_tokens += u.cache_read_input_tokens.unwrap_or(0);
                    usage.cache_creation_tokens += u.cache_creation_input_tokens.unwrap_or(0);
                }
            }
        }
        let mut cache = self.usage_cache.lock().unwrap_or_else(|e| e.into_inner());
        cache.insert(
            path,
            CachedUsage {
                size: meta.size,
                modified_ms: meta.modified_ms,
                usage: usage.clone(),
            },
        );
        trim_cache(&mut cache, USAGE_CACHE_CAP);
        Ok(usage)
    }

    async fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchHit>> {
        let root = self.projects_root();
        let q = query.to_lowercase();
        if q.is_empty() {
            return Ok(Vec::new());
        }
        let direct = needs_direct_parse(&q);

        // 先按 mtime 降序收集文件，命中优先给最近的会话
        let mut files: Vec<(PathBuf, String, u64)> = Vec::new();
        for dir_res in std::fs::read_dir(&root).into_iter().flatten() {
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
                // agent-*.jsonl 是子代理线程文件，不是独立会话，
                // 它的内容已在父会话搜索中覆盖，重复命中只会挤占 limit
                if native_id.starts_with("agent-") {
                    continue;
                }
                // 归档会话默认不参与搜索：sidecar 只有小 JSON，读取代价远低于整份解析
                if let Ok((archived, _, _, _)) = self.read_sidecar_meta(&path).await {
                    if archived {
                        continue;
                    }
                }
                let modified = std::fs::metadata(&path)
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                files.push((path, native_id, modified));
            }
        }
        files.sort_by_key(|f| std::cmp::Reverse(f.2));

        let mut hits = Vec::new();
        for (path, native_id, _) in files {
            if hits.len() >= limit {
                break;
            }
            let lines = match self.storage.read_lines(&path).await {
                Ok(l) => l,
                Err(_) => continue,
            };
            // 预筛：原始行里没有查询词就跳过，省掉整份 JSON 解析
            if !direct && !lines.iter().any(|l| l.to_lowercase().contains(&q)) {
                continue;
            }
            let mut seen = HashSet::new();
            let msgs = parse_messages(&lines, &native_id, 0, &mut seen);
            for m in &msgs {
                if let Some(snippet) = match_snippet(m, &q) {
                    hits.push(SearchHit {
                        message_id: m.id.clone(),
                        session_id: native_id.clone(),
                        snippet,
                    });
                    if hits.len() >= limit {
                        break;
                    }
                }
            }
        }
        Ok(hits)
    }

    async fn search_in_session(
        &self,
        native_id: &str,
        query: &str,
        limit: usize,
    ) -> Result<Vec<SearchHit>> {
        let q = query.to_lowercase();
        if q.is_empty() {
            return Ok(Vec::new());
        }
        let path = self.session_path(native_id)?;
        let sid = native_id.to_string();
        // 复用增量消息缓存：会话内搜索是逐键触发的，每次整份无缓存解析会拖垮大文件
        self.with_messages(&path, native_id, move |all| {
            let mut hits = Vec::new();
            for m in all {
                if let Some(snippet) = match_snippet(m, &q) {
                    hits.push(SearchHit {
                        message_id: m.id.clone(),
                        session_id: sid.clone(),
                        snippet,
                    });
                    if hits.len() >= limit {
                        break;
                    }
                }
            }
            hits
        })
        .await
    }

    fn session_file_path(&self, native_id: &str) -> Result<PathBuf> {
        self.session_path(native_id)
    }

    fn sidecar_path(&self, native_id: &str) -> Result<PathBuf> {
        let jsonl = self.session_path(native_id)?;
        Ok(jsonl.with_extension("clio.json"))
    }

    async fn fork(&self, native_id: &str) -> Result<String> {
        // 复制 JSONL 为新 uuid，并重写文件内每行的 sessionId —— 否则新文件内部 id 与
        // 文件名不一致，`claude --resume <新id>` 的行为不可预期
        let src = self.session_path(native_id)?;
        let new_id = uuid_v4()?;
        let dst = src.with_file_name(format!("{}.jsonl", new_id));
        let bytes = self.storage.read_file(&src).await?;
        // 字节级重写：非法 UTF-8 的行原样保留（from_utf8_lossy 会把副本写坏），
        // 且容忍 `"sessionId" : "x"` 这类任意空白写法
        let rewritten = rewrite_session_id(&bytes, native_id, &new_id);
        self.storage.write_file(&dst, &rewritten).await?;

        // 复制 sidecar（标题 / 标签），归档状态重置为未归档
        let src_sidecar = src.with_extension("clio.json");
        if self.storage.exists(&src_sidecar).await {
            if let Ok(raw) = self.storage.read_file(&src_sidecar).await {
                if let Ok(mut v) = serde_json::from_slice::<serde_json::Value>(&raw) {
                    if let Some(obj) = v.as_object_mut() {
                        // 副本不继承归档状态，也不继承置顶——
                        // 置顶是对原始会话的「书签」，分叉后是新会话，不该默认置顶（3.9）
                        obj.insert("archived".to_string(), serde_json::Value::Bool(false));
                        obj.remove("pinned");
                    }
                    let dst_sidecar = dst.with_extension("clio.json");
                    let content = serde_json::to_vec_pretty(&v)?;
                    self.storage.write_file(&dst_sidecar, &content).await?;
                }
            }
        }

        // 复制子代理线程：<project>/<native_id>/subagents/ → <project>/<new_id>/subagents/
        // 不复制的话，副本里的 toolUseResult.agentId 仍指向源会话的子代理文件
        if let Some(dir) = src.parent() {
            let src_sub = dir.join(native_id).join("subagents");
            if src_sub.is_dir() {
                let dst_sub = dir.join(&new_id).join("subagents");
                std::fs::create_dir_all(&dst_sub)
                    .with_context(|| format!("create_dir_all {}", dst_sub.display()))?;
                for entry in std::fs::read_dir(&src_sub)? {
                    let entry = entry?;
                    if !entry.file_type()?.is_file() {
                        continue;
                    }
                    std::fs::copy(entry.path(), dst_sub.join(entry.file_name()))?;
                }
            }
        }
        Ok(new_id)
    }

    fn resume_command(&self, native_id: &str) -> Option<String> {
        // id 加引号：native_id 通常是 UUID，不会含特殊字符，
        // 但加引号能防止含空格的异常值在 cmd /k 里被解析为多个参数（3.8）
        Some(format!("claude --resume \"{}\"", native_id))
    }
}

impl ClaudeAdapter {
    /// 带增量缓存读取整份会话消息，放到阻塞线程池执行：整份解析可能几百毫秒，
    /// 不能占着 async runtime 的 worker 线程。
    async fn with_messages<R>(
        &self,
        path: &Path,
        session_id: &str,
        f: impl FnOnce(&[Message]) -> R + Send + 'static,
    ) -> Result<R>
    where
        R: Send + 'static,
    {
        let cache = Arc::clone(&self.message_cache);
        let path = path.to_path_buf();
        let sid = session_id.to_string();
        tokio::task::spawn_blocking(move || with_messages_cached(&cache, &path, &sid, f))
            .await
            .map_err(|e| anyhow::anyhow!("message cache task failed: {}", e))?
    }
}

/// 带增量缓存读取整份会话消息；闭包在缓存锁内执行，只克隆真正需要的那一页。
/// 文件只追加时只解析新增字节（指纹一致才敢走增量），被重写则整份重解析。
fn with_messages_cached<R>(
    cache: &Mutex<Vec<CachedMessages>>,
    path: &Path,
    session_id: &str,
    f: impl FnOnce(&[Message]) -> R,
) -> Result<R> {
    let meta = std::fs::metadata(path).with_context(|| format!("metadata {}", path.display()))?;
    let size = meta.len();
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    // ── 锁外读取候选指纹（避免持锁期间做磁盘随机读，串行化并发请求）──
    // 先从缓存里读出 consumed，再在锁外算指纹，然后重新加锁决策。
    let (maybe_consumed, cached_fp, cached_modified) = {
        let guard = cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(e) = guard.iter().find(|c| c.path == path) {
            (Some(e.consumed), e.fingerprint, e.modified_ms)
        } else {
            (None, 0, 0)
        }
    };

    // 在锁外计算指纹（磁盘 I/O）
    let pre_fp = maybe_consumed.and_then(|c| fingerprint(path, c));

    let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(idx) = cache.iter().position(|c| c.path == path) {
        let consumed = cache[idx].consumed;
        // 若锁外算出的 consumed 与当前缓存一致，直接复用；否则重算
        let fp = if maybe_consumed == Some(consumed) {
            pre_fp
        } else {
            fingerprint(path, consumed)
        };
        let reusable = size >= consumed
            && modified_ms >= cached_modified
            && fp.is_some()
            && fp == Some(cached_fp);
        if reusable {
            if size > consumed {
                let (lines, valid) = read_tail_lines(path, consumed)?;
                if valid > 0 {
                    let entry = &mut cache[idx];
                    let base = entry.messages.len();
                    let mut seen = std::mem::take(&mut entry.seen_api_ids);
                    let mut fresh = parse_messages(&lines, session_id, base, &mut seen);
                    entry.messages.append(&mut fresh);
                    entry.seen_api_ids = seen;
                    entry.consumed += valid as u64;
                }
                let entry = &mut cache[idx];
                entry.modified_ms = modified_ms;
                entry.fingerprint = fingerprint(path, entry.consumed).unwrap_or(0);
            }
            let out = f(&cache[idx].messages);
            let item = cache.remove(idx);
            cache.push(item); // LRU：最近使用的挪到末尾
            return Ok(out);
        }
        cache.remove(idx);
    }

    let (lines, valid) = read_tail_lines(path, 0)?;
    let mut seen = HashSet::new();
    let messages = parse_messages(&lines, session_id, 0, &mut seen);
    let out = f(&messages);
    cache.push(CachedMessages {
        path: path.to_path_buf(),
        modified_ms,
        consumed: valid as u64,
        fingerprint: fingerprint(path, valid as u64).unwrap_or(0),
        messages,
        seen_api_ids: seen,
    });
    while cache.len() > MESSAGE_CACHE_CAP {
        cache.remove(0);
    }
    Ok(out)
}

impl ClaudeAdapter {
    /// 摘要缓存：会话列表每 3 秒刷新一次，命中缓存时只做 stat，不重解析整份 JSONL。
    /// sidecar 单独签名 —— 改名 / 打标签 / 归档只动 sidecar，jsonl 的 mtime 不变。
    async fn read_summary_cached(&self, path: &Path) -> Result<Session> {
        let meta = self.storage.file_meta(path).await?;
        let sidecar = path.with_extension("clio.json");
        let sidecar_sig = match std::fs::metadata(&sidecar) {
            Ok(m) => (
                m.len(),
                m.modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0),
            ),
            Err(_) => (0, 0),
        };
        {
            let cache = self.summary_cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(hit) = cache.get(path) {
                if hit.size == meta.size
                    && hit.modified_ms == meta.modified_ms
                    && hit.sidecar_sig == sidecar_sig
                {
                    return Ok(hit.session.clone());
                }
            }
        }
        let session = self.read_summary(path).await?;
        let mut cache = self.summary_cache.lock().unwrap_or_else(|e| e.into_inner());
        cache.insert(
            path.to_path_buf(),
            CachedSummary {
                size: meta.size,
                modified_ms: meta.modified_ms,
                sidecar_sig,
                session: session.clone(),
            },
        );
        trim_cache(&mut cache, SUMMARY_CACHE_CAP);
        Ok(session)
    }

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
                            // <system-reminder> 注入的内容不能作为会话标题：
                            // 过滤掉以 `<system-reminder` 开头的文本，避免泄露内部指令
                            let clean = text.trim();
                            if !clean.is_empty() && !clean.starts_with("<system-reminder") {
                                first_prompt = Some(clean.chars().take(200).collect());
                            }
                        }
                    }
                }
            }
            // 人类发起判定：promptSource == "typed"（终端输入）或 origin.kind == "human"。
            if let Some(ps) = &entry.prompt_source {
                if ps == "typed" || ps == "user" {
                    is_human_initiated = true;
                }
            }
            if entry.origin.as_ref().and_then(|o| o.kind.as_deref()) == Some("human") {
                is_human_initiated = true;
            }
            // 提前退出：摘要所需的关键字段一旦收集完整，不再扫剩余行。
            // 活跃会话每 3 秒整份重读，提前退出能把全量解析省掉大半。
            // 条件：cwd / created_at / first_prompt / is_human_initiated 四项都已确定
            if !cwd.is_empty() && created_at != 0 && first_prompt.is_some() && is_human_initiated {
                break;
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

        let (archived, tags, custom_title, pinned) = self
            .read_sidecar_meta(path)
            .await
            .unwrap_or((false, vec![], None, false));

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
            pinned,
            file_size: meta.size,
            is_human_initiated,
            extra,
        })
    }

    /// 读 sidecar：直接由 jsonl 路径推导，避免为拿路径再扫一遍项目目录
    async fn read_sidecar_meta(
        &self,
        jsonl_path: &Path,
    ) -> Result<(bool, Vec<String>, Option<String>, bool)> {
        let path = jsonl_path.with_extension("clio.json");
        if !self.storage.exists(&path).await {
            return Ok((false, vec![], None, false));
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
        let pinned = v.get("pinned").and_then(|p| p.as_bool()).unwrap_or(false);
        Ok((archived, tags, custom_title, pinned))
    }
}

/// Claude projects 子目录名 → cwd（编码规则：路径分隔符与特殊字符替换为 '-'）
fn decode_cwd_dir(dir_name: &str) -> String {
    // 简单启发式：Windows 盘符形如 "D--workspaces-sesward"
    // 无法无损还原（'-' 既可能来自分隔符也可能是原字符），
    // 读 summary 行里的 cwd 字段是准确来源，这里只做兜底展示。
    dir_name.to_string()
}

/// 标准 UUID v4（36 位带横线）—— Claude 的 sessionId 就是这个格式，
/// 之前拼出来的 32 位 hex 会被 CLI 当成非法 id。
/// 随机源用 getrandom（OS CSPRNG），不再靠 RandomState 哈希时间戳 + pid。
fn uuid_v4() -> Result<String> {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes)
        .map_err(|e| anyhow::anyhow!("OS random source unavailable: {}", e))?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
    bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant
    let mut hex = String::with_capacity(32);
    for b in bytes {
        hex.push(HEX[(b >> 4) as usize] as char);
        hex.push(HEX[(b & 0x0f) as usize] as char);
    }
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    ))
}

#[cfg(test)]
#[allow(clippy::useless_vec)]
mod tests {
    use super::*;

    fn user_line(uuid: &str, text: &str) -> String {
        serde_json::json!({
            "type": "user",
            "uuid": uuid,
            "timestamp": "2026-12-20T10:00:00.000Z",
            "message": { "role": "user", "content": text }
        })
        .to_string()
    }

    fn assistant_line(uuid: &str, api_id: &str, blocks: serde_json::Value) -> String {
        serde_json::json!({
            "type": "assistant",
            "uuid": uuid,
            "timestamp": "2026-12-20T10:00:01.000Z",
            "message": {
                "id": api_id,
                "role": "assistant",
                "content": blocks,
                "usage": {
                    "input_tokens": 10,
                    "output_tokens": 100,
                    "cache_read_input_tokens": 0,
                    "cache_creation_input_tokens": 0
                }
            }
        })
        .to_string()
    }

    /// 同一条 API 消息拆成多行（text 一行、tool_use 一行）且 usage 相同 →
    /// 只应统计一次，否则 token 用量虚高（实测约 +40%）
    #[test]
    fn usage_counted_once_per_api_message() {
        let lines = vec![
            assistant_line(
                "u1",
                "msg_1",
                serde_json::json!([{ "type": "text", "text": "hi" }]),
            ),
            assistant_line(
                "u2",
                "msg_1",
                serde_json::json!([{
                    "type": "tool_use", "id": "t1", "name": "Bash",
                    "input": { "command": "ls" }
                }]),
            ),
        ];
        let mut seen = HashSet::new();
        let msgs = parse_messages(&lines, "s", 0, &mut seen);
        assert_eq!(
            msgs.len(),
            2,
            "两行都是真实内容，不能按 message.id 去重丢消息"
        );
        let with_usage = msgs
            .iter()
            .filter(|m| m.extra.contains_key("tokenUsage"))
            .count();
        assert_eq!(with_usage, 1, "同一 message.id 只应带一次 usage");
    }

    /// 纯 thinking 的 assistant 消息以前会被整条丢弃
    #[test]
    fn thinking_only_message_is_kept() {
        let lines = vec![assistant_line(
            "u1",
            "msg_1",
            serde_json::json!([{ "type": "thinking", "thinking": "推理内容" }]),
        )];
        let mut seen = HashSet::new();
        let msgs = parse_messages(&lines, "s", 0, &mut seen);
        assert_eq!(msgs.len(), 1, "纯 thinking 消息不应被丢弃");
        assert!(msgs[0].content.contains("⟪think⟫推理内容⟪/think⟫"));
    }

    /// 父会话里带 toolUseResult.agentId 的 tool_result 行 —— 调用树靠它挂子代理
    #[test]
    fn agent_id_and_tool_use_id_captured() {
        let line = serde_json::json!({
            "type": "user",
            "uuid": "u1",
            "timestamp": "2026-12-20T10:00:02.000Z",
            "toolUseResult": { "agentId": "abc123" },
            "message": {
                "role": "user",
                "content": [{
                    "type": "tool_result",
                    "tool_use_id": "toolu_1",
                    "content": "done"
                }]
            }
        })
        .to_string();
        let mut seen = HashSet::new();
        let msgs = parse_messages(&[line], "s", 0, &mut seen);
        assert_eq!(msgs.len(), 1);
        assert_eq!(
            msgs[0].extra.get("agentId").and_then(|v| v.as_str()),
            Some("abc123")
        );
        assert_eq!(
            msgs[0].tool_results.first().map(|r| r.tool_use_id.as_str()),
            Some("toolu_1")
        );
    }

    /// 搜索应匹配解析后的正文，片段里不能出现原始 JSON 字段名
    #[test]
    fn search_matches_body_not_raw_json() {
        let lines = vec![user_line("u1", "帮我看看 tool_result 的用法")];
        let mut seen = HashSet::new();
        let msgs = parse_messages(&lines, "s", 0, &mut seen);
        let snippet = match_snippet(&msgs[0], "tool_result").expect("应命中正文");
        assert!(!snippet.contains("\"uuid\""), "片段不应是原始 JSON 行");
        assert!(match_snippet(&msgs[0], "不存在的词").is_none());
    }

    #[test]
    fn strip_markers_removes_paired_blocks() {
        assert_eq!(
            scan_content("a⟪tool:Bash⟫{\"command\":\"ls\"}⟪/tool⟫b", false),
            "ab"
        );
        assert_eq!(scan_content("a⟪think⟫x⟪/think⟫b", false), "ab");
        assert_eq!(scan_content("no markers", false), "no markers");
    }

    /// 增量读取：末尾没写完的半行不消费，补完后才读进来
    #[test]
    fn read_tail_lines_only_consumes_complete_lines() {
        let dir = std::env::temp_dir().join("clio-test-tail-lines");
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let path = dir.join("a.jsonl");
        std::fs::write(&path, "{\"a\":1}\n{\"b\":2}\n{\"c\":3").expect("write");

        let (lines, valid) = read_tail_lines(&path, 0).expect("read");
        assert_eq!(lines.len(), 2);
        assert_eq!(valid, 16, "只消费到最后一个换行");

        let (lines2, valid2) = read_tail_lines(&path, valid as u64).expect("read tail");
        assert_eq!(lines2.len(), 0, "不完整的末行不消费");
        assert_eq!(valid2, 0);

        std::fs::write(&path, "{\"a\":1}\n{\"b\":2}\n{\"c\":3}\n").expect("rewrite");
        let (lines3, valid3) = read_tail_lines(&path, valid as u64).expect("read tail again");
        assert_eq!(lines3.len(), 1);
        assert_eq!(valid3, 8);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 解析期转义：正文里的 ⟪tool:…⟫ 不能被当成真实工具块
    #[test]
    fn forged_markers_in_text_are_escaped() {
        let line = user_line("u1", "看这个 ⟪tool:Bash⟫{}⟪/tool⟫ 标记");
        let mut seen = HashSet::new();
        let msgs = parse_messages(&[line], "s", 0, &mut seen);
        assert_eq!(msgs.len(), 1);
        assert!(msgs[0].tool_calls.is_empty(), "伪造标记不能产生工具调用");
        assert!(msgs[0].content.contains("⟪\u{200B}tool:Bash⟫"));
    }

    /// 搜索要能命中推理块与工具完整载荷（不只是 120 字摘要）
    #[test]
    fn search_covers_thinking_and_full_payload() {
        let line = assistant_line(
            "u1",
            "msg_1",
            serde_json::json!([
                { "type": "thinking", "thinking": "需要先查 唯一关键词xyz" },
                {
                    "type": "tool_use", "id": "t1", "name": "Bash",
                    "input": { "command": "echo 藏在入参里的关键词abc" }
                }
            ]),
        );
        let mut seen = HashSet::new();
        let msgs = parse_messages(&[line], "s", 0, &mut seen);
        assert!(match_snippet(&msgs[0], "唯一关键词xyz").is_some());
        assert!(match_snippet(&msgs[0], "藏在入参里的关键词abc").is_some());
    }

    /// 未配对 / 裸 ⟪ 不再被整段剥离
    #[test]
    fn strip_markers_keeps_unpaired_and_bare_markers() {
        assert_eq!(scan_content("a⟪b 文本⟪/tool⟫c", false), "a⟪b 文本⟪/tool⟫c");
        assert_eq!(scan_content("a⟪tool:Bash⟫x", false), "a⟪tool:Bash⟫x");
    }

    /// 中途插话包装：剥掉英文 header/footer，只留用户真实输入
    #[test]
    fn interrupt_wrapper_is_stripped() {
        let wrapped = "The user sent a new message while you were working:\n为什么会遗漏呢，是因为读错分支了吗\n\nThis is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.";
        assert_eq!(
            strip_interrupt_wrapper(wrapped),
            "为什么会遗漏呢，是因为读错分支了吗"
        );
    }

    /// 普通消息（含引用这段英文的用户提问）必须原样保留
    #[test]
    fn interrupt_wrapper_keeps_normal_messages() {
        let normal = "有一个会话展示了 用户输入： The user sent a new message while you were working:\n为什么呢";
        assert_eq!(strip_interrupt_wrapper(normal), normal);
        assert_eq!(strip_interrupt_wrapper("普通消息"), "普通消息");
    }

    /// fork 的 sessionId 重写：容忍空白写法、保留非法 UTF-8 字节
    #[test]
    fn rewrite_session_id_is_byte_safe() {
        let old = "11111111-2222-3333-4444-555555555555";
        let new = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let mut input: Vec<u8> = Vec::new();
        input.extend_from_slice(b"{\"sessionId\":\"");
        input.extend_from_slice(old.as_bytes());
        input.extend_from_slice(b"\",\"x\":\"");
        input.extend_from_slice(&[0xff, 0xfe]);
        input.extend_from_slice(b"\"}\n{\"sessionId\" : \"");
        input.extend_from_slice(old.as_bytes());
        input.extend_from_slice(b"\",\"y\":1}\n{\"sessionId\":\"other\"}\n");

        let out = rewrite_session_id(&input, old, new);
        let text = String::from_utf8_lossy(&out);
        assert_eq!(text.matches(new).count(), 2, "两种空白写法都要替换");
        assert!(text.contains("\"sessionId\":\"other\""), "别的 id 不能动");
        assert!(
            out.windows(2).any(|w| w == [0xff, 0xfe]),
            "非法字节必须保留"
        );
    }

    /// 指纹：中间被原地重写（大小不变）也要失效
    #[test]
    fn fingerprint_detects_middle_rewrite() {
        let dir = std::env::temp_dir().join("clio-test-fingerprint");
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let path = dir.join("a.jsonl");
        let mut data = vec![b'a'; 200_000];
        std::fs::write(&path, &data).expect("write");
        let before = fingerprint(&path, data.len() as u64).expect("fp");
        data[100_000] = b'b';
        std::fs::write(&path, &data).expect("rewrite");
        let after = fingerprint(&path, data.len() as u64).expect("fp");
        assert_ne!(before, after, "中间重写必须让指纹失效");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 子代理文件两种布局都要能找到（本机新会话都是 <sid>/subagents/ 布局）
    #[test]
    fn agent_file_path_supports_both_layouts() {
        let dir = std::env::temp_dir().join("clio-test-agent-path");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sid-1").join("subagents")).expect("mkdir");
        std::fs::write(dir.join("agent-flat1.jsonl"), "{}").expect("write");
        std::fs::write(
            dir.join("sid-1")
                .join("subagents")
                .join("agent-nested1.jsonl"),
            "{}",
        )
        .expect("write");

        assert_eq!(
            agent_file_path(&dir, "sid-1", "flat1"),
            Some(dir.join("agent-flat1.jsonl"))
        );
        assert_eq!(
            agent_file_path(&dir, "sid-1", "nested1"),
            Some(
                dir.join("sid-1")
                    .join("subagents")
                    .join("agent-nested1.jsonl")
            )
        );
        assert_eq!(agent_file_path(&dir, "sid-1", "missing"), None);
        // 目录穿越必须被拒
        assert_eq!(agent_file_path(&dir, "sid-1", "../../evil"), None);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
