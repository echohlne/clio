// local.rs — 本地文件系统实现（std::fs + 跨平台路径）
//
// 所有磁盘方法都在 async 签名里执行阻塞 std::fs：Tauri 命令跑在
// tokio worker 线程上，直接做 I/O 会把 worker 占住，列表轮询 / 消息
// 加载会被慢磁盘串行化。因此每个方法把工作丢进 spawn_blocking，
// 真正的阻塞只发生在专用阻塞线程池里。

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use async_trait::async_trait;

use super::{FileMeta, Storage};

pub struct LocalStorage;

#[async_trait]
impl Storage for LocalStorage {
    async fn read_lines(&self, path: &Path) -> Result<Vec<String>> {
        let path = path.to_path_buf();
        run_blocking(move || read_lines_blocking(&path)).await
    }

    async fn write_file(&self, path: &Path, content: &[u8]) -> Result<()> {
        let path = path.to_path_buf();
        let content = content.to_vec();
        run_blocking(move || write_file_blocking(&path, &content)).await
    }

    async fn read_file(&self, path: &Path) -> Result<Vec<u8>> {
        let path = path.to_path_buf();
        run_blocking(move || {
            std::fs::read(&path).with_context(|| format!("read {}", path.display()))
        })
        .await
    }

    async fn exists(&self, path: &Path) -> bool {
        let path = path.to_path_buf();
        run_blocking(move || Ok(path.exists()))
            .await
            .unwrap_or(false)
    }

    async fn create_dir_all(&self, path: &Path) -> Result<()> {
        let path = path.to_path_buf();
        run_blocking(move || {
            std::fs::create_dir_all(&path)
                .with_context(|| format!("create_dir_all {}", path.display()))
        })
        .await
    }

    async fn list_dir(&self, path: &Path) -> Result<Vec<PathBuf>> {
        let path = path.to_path_buf();
        run_blocking(move || list_dir_blocking(&path)).await
    }

    async fn file_meta(&self, path: &Path) -> Result<FileMeta> {
        let path = path.to_path_buf();
        run_blocking(move || file_meta_blocking(&path)).await
    }

    fn home_dir(&self) -> PathBuf {
        // dirs crate 跨平台：Windows = %USERPROFILE%，macOS/Linux = $HOME
        dirs::home_dir().unwrap_or_else(|| PathBuf::from("/tmp"))
    }

    fn app_data_dir(&self, app_name: &str) -> PathBuf {
        // Windows: %APPDATA%\<app>，macOS: ~/Library/Application Support/<app>，Linux: ~/.local/share/<app>
        dirs::data_local_dir()
            .unwrap_or_else(|| self.home_dir().join(".local").join("share"))
            .join(app_name)
    }
}

/// 把阻塞工作丢进 tokio 阻塞线程池执行（join 失败如 panic 转为 Err）
async fn run_blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| anyhow::anyhow!("blocking storage task failed: {}", e))?
}

// ── 阻塞实现（只在阻塞线程池里调用）─────────────────────────────────────────

fn read_lines_blocking(path: &Path) -> Result<Vec<String>> {
    use std::io::BufRead;
    let file = std::fs::File::open(path).with_context(|| format!("open {}", path.display()))?;
    let reader = std::io::BufReader::new(file);
    let mut lines = Vec::new();
    for line in reader.lines() {
        match line {
            Ok(l) => lines.push(l),
            // 非法 UTF-8 的单行跳过；真正的读取错误则停止，
            // 否则 Lines 在出错后会持续产出 Err，filter_map 会永远循环
            Err(e) if e.kind() == std::io::ErrorKind::InvalidData => continue,
            Err(_) => break,
        }
    }
    Ok(lines)
}

fn write_file_blocking(path: &Path, content: &[u8]) -> Result<()> {
    // 原子写入：先写临时文件再 rename，避免写入中途崩溃产生残破文件
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, content).with_context(|| format!("write tmp {}", tmp.display()))?;
    if let Err(e) = std::fs::rename(&tmp, path) {
        // rename 失败时不要把临时文件留在目标目录里（fork 会写到 ~/.claude/projects）
        let _ = std::fs::remove_file(&tmp);
        return Err(anyhow::Error::new(e).context(format!("rename tmp → {}", path.display())));
    }
    Ok(())
}

fn list_dir_blocking(path: &Path) -> Result<Vec<PathBuf>> {
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(path).with_context(|| format!("read_dir {}", path.display()))? {
        let entry = entry?;
        entries.push(entry.path());
    }
    Ok(entries)
}

fn file_meta_blocking(path: &Path) -> Result<FileMeta> {
    let meta = std::fs::metadata(path).with_context(|| format!("metadata {}", path.display()))?;
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Ok(FileMeta {
        size: meta.len(),
        modified_ms,
    })
}
