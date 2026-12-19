// core — 统一数据模型 + 业务接口（Layer 2）
//
// 这一层不知道任何具体 AI 工具的存储格式，也不知道前端存在。
// 只定义"会话浏览器"领域的抽象与业务规则。

pub mod model;
pub mod store;

pub use model::{Cursor, Message, MessageContent, MessagePage, Role, SearchHit, Session, TokenUsage};
pub use store::{ListOpts, SessionStore};
