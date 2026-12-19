// adapters — 模型适配层（Layer 3）
//
// 每个 AI 工具一个模块，实现 core::store::SessionStore trait。
// 核心层和展示层永远不直接依赖这里的具体类型，只通过 Arc<dyn SessionStore>。

pub mod claude;

pub use claude::ClaudeAdapter;
