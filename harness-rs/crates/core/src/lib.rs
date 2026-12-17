//! WorldBase Harness 核心：Hub（状态与服务编排）、Agent 循环、JSON-RPC dispatcher。

pub mod agent;
pub mod application;
mod approval_review;
pub mod context;
pub mod dispatcher;
mod document_rewrite;
pub mod hub;
pub mod lan;
mod memory_compaction;
pub mod permissions;
mod privacy;
pub mod studio;
mod subagents;
pub mod tool_results;
mod tool_scheduler;

pub use agent::{start_chat, to_llm_messages, ChatRun};
pub use dispatcher::ConnectionContext;
pub use hub::Hub;
