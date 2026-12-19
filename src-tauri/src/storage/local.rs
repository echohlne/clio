// local.rs — 本地文件系统实现（std::fs + 跨平台路径）

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use async_trait::async_trait;

use super::{FileMeta, Storage};

pub struct LocalStorage;

#[async_trait]
impl Storage for LocalStorage {
    async fn read_lines(&self, path: &Path) -> Result<Vec<String>> {
        use std::io::BufRead;
        let file = std::fs::File::open(path)
            .with_context(|| format!("open {}", path.display()))?;
        let reader = std::io::BufReader::new(file);
        Ok(reader.lines().filter_map(|l| l.ok()).collect())
    }

    async fn write_file(&self, path: &Path, content: &[u8]) -> Result<()> {
        // 原子写入：先写临时文件再 rename，避免写入中途崩溃产生残破文件
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, content)
            .with_context(|| format!("write tmp {}", tmp.display()))?;
        std::fs::rename(&tmp, path)
            .with_context(|| format!("rename tmp → {}", path.display()))?;
        Ok(())
    }

    async fn read_file(&self, path: &Path) -> Result<Vec<u8>> {
        std::fs::read(path)
            .with_context(|| format!("read {}", path.display()))
    }

    async fn exists(&self, path: &Path) -> bool {
        path.exists()
    }

    async fn list_dir(&self, path: &Path) -> Result<Vec<PathBuf>> {
        let mut entries = Vec::new();
        for entry in std::fs::read_dir(path)
            .with_context(|| format!("read_dir {}", path.display()))?
        {
            let entry = entry?;
            entries.push(entry.path());
        }
        Ok(entries)
    }

    async fn file_meta(&self, path: &Path) -> Result<FileMeta> {
        let meta = std::fs::metadata(path)
            .with_context(|| format!("metadata {}", path.display()))?;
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
