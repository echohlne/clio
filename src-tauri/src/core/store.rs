// store.rs — 模型适配层接口（Layer 3 的抽象）
//
// 每个 AI 工具一个实现（ClaudeAdapter / CodexAdapter / ...）。
// 接口全部 async：当前是本地文件实现，未来可平滑替换为远程实现。

use anyhow::Result;
use async_trait::async_trait;
use std::path::PathBuf;

use super::model::{MessagePage, SearchHit, Session, TokenUsage};

#[derive(Debug, Default, Clone)]
pub struct ListOpts {
    pub include_archived: bool,
    pub search: Option<String>,
    /// 只看人类在终端发起的会话
    pub human_only: bool,
}

#[async_trait]
pub trait SessionStore: Send + Sync {
    /// 工具标识（写入 Session.source）
    fn source(&self) -> &'static str;

    /// 列出会话（按 lastModified 降序由适配器保证）
    async fn list_sessions(&self, opts: &ListOpts) -> Result<Vec<Session>>;

    /// 单会话元数据
    async fn get_session(&self, native_id: &str) -> Result<Session>;

    /// 分页读取消息（cursor 为 None 时从头开始）
    async fn get_messages(
        &self,
        native_id: &str,
        cursor: Option<&str>,
        page_size: usize,
    ) -> Result<MessagePage>;

    /// 从尾部反向读最新 N 条（首屏加载）
    async fn get_last_messages(&self, native_id: &str, count: usize) -> Result<MessagePage>;

    /// 会话累计 token 用量
    async fn get_usage(&self, native_id: &str) -> Result<TokenUsage>;

    /// 跨会话全文搜索
    async fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchHit>>;

    /// 单会话内全文搜索（返回命中的 messageId + 上下文片段）
    /// 默认显式报错：静默返回空会让前端把「适配器不支持」显示成「无匹配」。
    async fn search_in_session(
        &self,
        native_id: &str,
        query: &str,
        limit: usize,
    ) -> Result<Vec<SearchHit>> {
        let _ = (native_id, query, limit);
        Err(anyhow::anyhow!(
            "search_in_session is not supported by this adapter"
        ))
    }

    /// 调用树用：整段会话消息 + 归属到具体工具调用的子代理（sidechain）线程。
    /// 默认退化为普通尾部读取；能识别子代理文件的适配器应覆盖它。
    async fn get_tree_messages(&self, native_id: &str, limit: usize) -> Result<MessagePage> {
        self.get_last_messages(native_id, limit).await
    }

    // ── 路径 / 元数据 ─────────────────────────────────────────────────────────

    /// JSONL 原始文件路径
    fn session_file_path(&self, native_id: &str) -> Result<PathBuf>;

    /// 元数据 sidecar 路径（<sessionId>.clio.json）
    fn sidecar_path(&self, native_id: &str) -> Result<PathBuf>;

    /// 分叉会话：复制 JSONL 为新 id，返回新 native_id
    async fn fork(&self, native_id: &str) -> Result<String>;

    // ── 可选能力 ──────────────────────────────────────────────────────────────

    /// 打开终端并 resume（只有具备 CLI 的工具支持；默认不支持）
    fn resume_command(&self, native_id: &str) -> Option<String> {
        let _ = native_id;
        None
    }
}
