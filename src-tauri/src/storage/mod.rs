// storage — 系统适配层（Layer 4）
//
// 抽象文件系统操作，与具体平台/位置解耦。
// 当前唯一实现：LocalStorage（std::fs）。
// 未来可加：RemoteStorage（HTTP/WebSocket）、S3Storage 等。

pub mod local;
pub use local::LocalStorage;

use std::path::{Path, PathBuf};

use anyhow::Result;
use async_trait::async_trait;

#[async_trait]
pub trait Storage: Send + Sync {
    /// 读取文件所有行
    async fn read_lines(&self, path: &Path) -> Result<Vec<String>>;

    /// 写文件（原子写入，先写临时文件再 rename）
    async fn write_file(&self, path: &Path, content: &[u8]) -> Result<()>;

    /// 读文件内容
    async fn read_file(&self, path: &Path) -> Result<Vec<u8>>;

    /// 文件是否存在
    async fn exists(&self, path: &Path) -> bool;

    /// 递归创建目录（相当于 mkdir -p）
    async fn create_dir_all(&self, path: &Path) -> Result<()>;

    /// 列出目录下所有直接子项
    async fn list_dir(&self, path: &Path) -> Result<Vec<PathBuf>>;

    /// 获取文件元数据（大小、修改时间 Unix ms）
    async fn file_meta(&self, path: &Path) -> Result<FileMeta>;

    // ── 平台路径 ──────────────────────────────────────────────────────────────

    /// 当前用户 home 目录
    fn home_dir(&self) -> PathBuf;

    /// 应用数据目录（写入 rename/tag/archive 元数据用）
    fn app_data_dir(&self, app_name: &str) -> PathBuf;
}

#[derive(Debug, Clone)]
pub struct FileMeta {
    pub size: u64,
    pub modified_ms: u64,
}
