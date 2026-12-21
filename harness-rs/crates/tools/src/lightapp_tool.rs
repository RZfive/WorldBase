//! 将 Agent 生成的单页 HTML 小工具保存到本机工具库。

use super::{require_str, Tool, ToolServices};
use anyhow::Result;
use async_trait::async_trait;
use serde_json::{json, Value};

pub struct CreateLightAppTool;

#[async_trait]
impl Tool for CreateLightAppTool {
    fn name(&self) -> &str {
        "create_lightweight_app"
    }
    fn description(&self) -> &str {
        "用户想要可直接使用的手机小工具或轻应用时，调用此工具创建并保存完整单页 HTML。\
         按需求实现可操作的功能，界面简洁，突出主要操作，适配窄屏、触控和深浅色模式。\
         所有样式、脚本和素材内联，不依赖网络、外部库或后端。"
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "name": { "type": "string", "description": "简短、能说明用途的小工具名称" },
                "html": { "type": "string", "description": "以 <!DOCTYPE html> 开头的完整文档，包含 UTF-8、移动端 viewport 和内联 CSS/JS，不加 Markdown 围栏。需要保存输入时，兼容本地存储不可用的情况。" }
            },
            "required": ["name", "html"]
        })
    }
    fn domain(&self) -> &str {
        "core"
    }
    fn permission(&self) -> &str {
        "ask"
    }
    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let name = require_str(&input, "name")?;
        let html = require_str(&input, "html")?;
        let id = uuid::Uuid::new_v4().to_string();
        let dir = worldbase_memory::Store::default_dir()
            .join("lightweight-apps")
            .join(&id);
        std::fs::create_dir_all(&dir)?;
        std::fs::write(dir.join("index.html"), html)?;
        let app = worldbase_protocol::types::LightApp {
            id: id.clone(),
            name: name.to_string(),
            created_at: worldbase_protocol::event::now_rfc3339(),
        };
        services.store.add_lightapp(&id, name)?;
        Ok(json!({
            "app": app,
            "url": "/lightapp/".to_string() + id.as_str(),
            "note": "小工具已创建，可从本机工具库打开。"
        }))
    }
}
