//! 文档工具：doc_parse / doc_write。

use super::{require_str, Tool, ToolServices};
use anyhow::Result;
use async_trait::async_trait;
use serde_json::{json, Value};

pub(crate) mod new_office;
pub use new_office::check_extension as check_document_extension;
use new_office::NewOffice;

pub struct DocParseTool;

#[async_trait]
impl Tool for DocParseTool {
    fn name(&self) -> &str {
        "doc_parse"
    }
    fn electron_native(&self) -> bool {
        true
    }
    fn description(&self) -> &str {
        "解析文档（xlsx/pdf/docx/pptx/csv/json/md/txt）为结构化文本"
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": { "path": { "type": "string" } },
            "required": ["path"]
        })
    }
    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let path = require_str(&input, "path")?;
        let full = services.workspace_path(path);
        services.ensure_workspace_path(&full)?;
        let mut parsed = worldbase_docs::parse_file(&full)?;
        let artifact =
            crate::document_artifacts::import_parsed_document(&services.workspace, &full, &parsed)?;
        if let Some(result) = parsed.as_object_mut() {
            result.insert("artifact_id".into(), json!(artifact.id));
            result.insert("artifactId".into(), json!(artifact.id));
        }
        Ok(parsed)
    }
}

pub struct DocWriteTool;

#[async_trait]
impl Tool for DocWriteTool {
    fn name(&self) -> &str {
        "doc_write"
    }
    fn electron_native(&self) -> bool {
        true
    }
    fn description(&self) -> &str {
        "新建文档：kind=markdown/csv/docx/xlsx/pptx/text/json。已导入或已存在的 Office 文档请使用 doc_draft 生成修改草稿。"
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": { "type": "string" },
                "kind": { "type": "string", "enum": ["markdown", "csv", "docx", "xlsx", "pptx", "text", "json"] },
                "content": { "type": "string", "description": "markdown/text/json 内容" },
                "header": { "type": "array", "items": { "type": "string" }, "description": "csv 表头" },
                "rows": { "type": "array", "items": { "type": "array" }, "description": "csv/xlsx 行。xlsx 保留数值、布尔值与空值类型，字符串按原文写入，编号请使用字符串。" },
                "sheet_name": { "type": "string", "description": "xlsx 工作表名称，默认 Sheet1" },
                "sheetName": { "type": "string", "description": "xlsx 工作表名称别名，默认 Sheet1" },
                "sheets": {
                    "type": "array", "minItems": 1, "description": "xlsx 多表，每张表提供名称和行数据",
                    "items": { "type": "object", "properties": {
                        "name": { "type": "string" }, "rows": { "type": "array", "items": { "type": "array" } }
                    }, "required": ["name", "rows"] }
                },
                "expected_slide_count": { "type": "integer", "minimum": 1, "description": "用户明确要求的总页数。按要求填写，用于写入前检查。" },
                "expected_body_paragraph_count": { "type": "integer", "minimum": 0, "description": "整份演示文稿应有的非空正文段落数，不含标题。只有明确要求全稿仅含标题时才填 0。" },
                "slides": {
                    "type": "array", "minItems": 1,
                    "description": "pptx 每页一个对象，标题与正文放在一起。只有明确要求时才另加封面。",
                    "items": {
                        "type": "object", "additionalProperties": false,
                        "properties": {
                            "title": { "type": "string" },
                            "content": { "type": "array", "items": { "type": "string" }, "description": "本页全部正文段落，每段一个字符串。纯标题页可省略。" }
                        },
                        "required": ["title"]
                    }
                },
                "blocks": {
                    "type": "array",
                    "description": "docx 文档块；type 可为 heading、paragraph、bullet 或 bold",
                    "items": {
                        "type": "object",
                        "properties": {
                            "type": { "type": "string", "enum": ["heading", "paragraph", "bullet", "bold"] },
                            "text": { "type": "string" },
                            "level": { "type": "integer", "minimum": 1, "maximum": 9, "description": "heading 层级，默认 1" }
                        },
                        "required": ["text"]
                    }
                }
            },
            "required": ["path", "kind"]
        })
    }
    fn permission(&self) -> &str {
        "ask"
    }
    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let path = strict_required_string(&input, "path")?;
        let kind = strict_required_string(&input, "kind")?;
        let full = services.workspace_path(path);
        services.ensure_workspace_path(&full)?;
        crate::document_artifacts::ensure_document_write_allowed(&services.workspace, &full)?;
        new_office::check_extension(&full, kind)?;
        if kind == "pptx" {
            check_deck_intent(&input)?;
        }
        if let Some(parent) = full.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }

        match kind {
            "markdown" | "text" | "json" => {
                let content = strict_required_string(&input, "content")?;
                worldbase_docs::edit::write_text(&full, content)?;
            }
            "csv" => {
                let header = string_array(&input, "header")?;
                let rows = rows_array(&input, "rows")?;
                worldbase_docs::edit::write_csv(&full, &header, &rows)?;
            }
            "docx" | "xlsx" | "pptx" => create_office_document(&full, kind, &input)?,
            other => anyhow::bail!("unsupported doc kind: {other}"),
        }
        let mut receipt = json!({ "path": path, "kind": kind, "written": true });
        if matches!(kind, "docx" | "pptx" | "xlsx") {
            receipt["readback_checked"] = json!(true);
        }
        if kind == "pptx" {
            add_slide_counts(&mut receipt, &input);
        }
        Ok(receipt)
    }
}

/// The tool and the document RPC resolve paths and check write permissions
/// separately, but share the exact same input checks, readback and publication.
pub fn create_office_document(path: &std::path::Path, kind: &str, input: &Value) -> Result<()> {
    match kind {
        "docx" => {
            let blocks = blocks_from_input(input)?;
            anyhow::ensure!(!blocks.is_empty(), "Word files require blocks or content");
            NewOffice::Word(&blocks).save(path)
        }
        "xlsx" => {
            if let Some(sheets) = input["sheets"].as_array() {
                for (i, sheet) in sheets.iter().enumerate() {
                    anyhow::ensure!(sheet.get("rows").is_some(), "sheets[{i}].rows is required");
                }
            } else {
                anyhow::ensure!(
                    input.get("rows").is_some() || input.get("sheets").is_some(),
                    "Excel files require rows or sheets. Use rows: [] for an empty sheet."
                );
            }
            NewOffice::Excel(&sheets_from_input(input)?).save(path)
        }
        "pptx" => NewOffice::PowerPoint(&new_slides(input)?).save(path),
        _ => anyhow::bail!("unsupported Office format: {kind}"),
    }
}

// A requested length is independent of the number of slides actually
// assembled. Check it before publishing a new, non-overwritable document.
// Editing an existing draft retains the original ops contract.
pub(crate) fn new_slides(input: &Value) -> Result<Vec<worldbase_docs::edit::Slide>> {
    let slides = slides_from_input(input)?;
    anyhow::ensure!(!slides.is_empty(), "PowerPoint requires at least one slide");
    if let Some(count) = input.get("expected_slide_count") {
        let count = count
            .as_u64()
            .filter(|n| *n > 0)
            .ok_or_else(|| anyhow::anyhow!("expected_slide_count must be a positive integer"))?;
        anyhow::ensure!(count == slides.len() as u64,
            "Expected {count} slides, got {}. Pair each title with its content. Remove unrequested cover slides. No file was written.", slides.len());
    }
    if let Some(count) = input.get("expected_body_paragraph_count") {
        let expected = count.as_u64().ok_or_else(|| {
            anyhow::anyhow!("expected_body_paragraph_count must be a non-negative integer")
        })?;
        let actual = body_paragraph_count(input);
        anyhow::ensure!(expected == actual as u64,
            "Expected {expected} body paragraphs, got {actual}. Check each slide's content array against the request. No file was written.");
    }
    let mut covers = std::collections::HashSet::new();
    for (i, slide) in slides.iter().enumerate() {
        let item = &input["slides"][i];
        // A misspelled field should not silently turn a page into a cover.
        if item.as_object().is_some_and(|obj| {
            obj.iter().any(|(key, value)| {
                !matches!(key.as_str(), "title" | "content") && !value.is_null()
            })
        }) {
            anyhow::bail!("slides[{i}] needs body paragraphs under content as a string array. No file was written.");
        }
        // Repeated section headings with distinct bodies and a title page
        // followed by a detail page with the same heading are both valid.
        if input.get("expected_slide_count").is_none()
            && slide.content.iter().all(|line| line.trim().is_empty())
            && !covers.insert(slide.title.trim())
        {
            anyhow::bail!("slides[{i}] repeats a title-only page. Put that slide's paragraphs together in one content array. If repeated title pages are intentional, set expected_slide_count to confirm. No file was written.");
        }
    }
    Ok(slides)
}

// A model may try to create the cover first and append the body later.
// New Office files cannot be overwritten. Ask for an explicit zero before
// either agent tool publishes a deck with no body text. This check does not
// change the direct document RPC or the draft editor's title-only pages.
pub(crate) fn check_deck_intent(input: &Value) -> Result<()> {
    if input["slides"]
        .as_array()
        .is_some_and(|slides| !slides.is_empty())
        && input.get("expected_body_paragraph_count").is_none()
        && body_paragraph_count(input) == 0
    {
        anyhow::bail!("All slides are title-only. No file was written. Create the complete presentation in one call with all body paragraphs in each slide's content array. Only if the user wants titles alone, set expected_body_paragraph_count to 0.");
    }
    Ok(())
}

fn body_paragraph_count(input: &Value) -> usize {
    input["slides"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|slide| slide["content"].as_array())
        .flatten()
        .filter_map(Value::as_str)
        .flat_map(str::lines)
        .filter(|s| !s.trim().is_empty())
        .count()
}

// Called only after NewOffice has verified the slide count and every
// nonempty line against the reopened package. Never echo user slide text.
pub(crate) fn add_slide_counts(receipt: &mut Value, input: &Value) {
    let Some(slides) = input["slides"].as_array() else {
        return;
    };
    receipt["slide_count"] = json!(slides.len());
    receipt["body_paragraph_count"] = json!(body_paragraph_count(input));
}

fn strict_required_string<'a>(input: &'a Value, key: &str) -> Result<&'a str> {
    match input.get(key) {
        Some(Value::String(value)) => Ok(value),
        Some(_) => anyhow::bail!("{key} must be a string"),
        None => anyhow::bail!("missing {key}"),
    }
}

fn optional_string_alias(input: &Value, aliases: &[&str]) -> Result<Option<String>> {
    let Some((key, value)) = aliases
        .iter()
        .find_map(|key| input.get(*key).map(|value| (*key, value)))
    else {
        return Ok(None);
    };
    match value {
        Value::String(value) if !value.trim().is_empty() => Ok(Some(value.to_string())),
        Value::String(_) => anyhow::bail!("{key} must not be empty"),
        _ => anyhow::bail!("{key} must be a string"),
    }
}

fn string_array(input: &Value, key: &str) -> Result<Vec<String>> {
    let Some(value) = input.get(key) else {
        return Ok(Vec::new());
    };
    let values = value
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("{key} must be an array of strings"))?;
    values
        .iter()
        .enumerate()
        .map(|(index, value)| {
            value
                .as_str()
                .map(ToOwned::to_owned)
                .ok_or_else(|| anyhow::anyhow!("{key}[{index}] must be a string"))
        })
        .collect()
}

fn rows_array(input: &Value, key: &str) -> Result<Vec<Vec<String>>> {
    rows_with(input, key, value_to_cell)
}

fn xlsx_rows(input: &Value) -> Result<Vec<Vec<worldbase_docs::ops::CellValue>>> {
    use worldbase_docs::ops::CellValue;
    rows_with(input, "rows", |cell| match cell {
        Value::Number(number) => CellValue::Number(number.clone()),
        Value::Bool(value) => CellValue::Boolean(*value),
        Value::Null => CellValue::Empty,
        other => CellValue::Text(value_to_cell(other)),
    })
}

// The optional local header precedes the matrix. To deliberately include
// identical rows, supply both in rows with no separate header.
pub(crate) fn local_sheet_rows(input: &Value) -> Result<Vec<Vec<worldbase_docs::ops::CellValue>>> {
    use worldbase_docs::ops::CellValue;
    if let Some(rows) = input["rows"].as_array() {
        for (i, row) in rows.iter().enumerate() {
            if let Some(cells) = row.as_array() {
                anyhow::ensure!(
                    cells.iter().all(|v| !v.is_object() && !v.is_array()),
                    "rows[{i}] must contain strings, numbers, booleans or null. Put literal text in strings."
                );
            }
        }
    }
    let mut rows = xlsx_rows(input)?;
    if let Some(value) = input.get("headers") {
        let headers = value
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("headers must be a string array"))?;
        if !headers.is_empty() {
            let header = headers.iter()
                .map(|v| v.as_str().map(|s| CellValue::Text(s.to_owned()))
                    .ok_or_else(|| anyhow::anyhow!("headers must be a flat string array. Include typed header cells directly in rows.")))
                .collect::<Result<Vec<_>>>()?;
            anyhow::ensure!(rows.first() != Some(&header),
                "headers repeats the first row. Supply the full matrix once in rows without headers. No file was written.");
            rows.insert(0, header);
        }
    }
    Ok(rows)
}

fn rows_with<T>(input: &Value, key: &str, convert: fn(&Value) -> T) -> Result<Vec<Vec<T>>> {
    let Some(value) = input.get(key) else {
        return Ok(Vec::new());
    };
    let rows = value
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("{key} must be a two-dimensional array"))?;
    rows.iter()
        .enumerate()
        .map(|(row_index, row)| {
            let cells = row
                .as_array()
                .ok_or_else(|| anyhow::anyhow!("{key}[{row_index}] must be an array"))?;
            Ok(cells.iter().map(convert).collect())
        })
        .collect()
}

fn value_to_cell(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// input.blocks = [{type: heading|paragraph|bullet|bold, text, level?}]
fn blocks_from_input(input: &Value) -> Result<Vec<worldbase_docs::edit::DocBlock>> {
    let Some(value) = input.get("blocks") else {
        let mut blocks = Vec::new();
        if let Some(content) = input.get("content").and_then(Value::as_str) {
            for para in content.split("\n\n") {
                blocks.push(worldbase_docs::edit::DocBlock::Paragraph(para.into()));
            }
        }
        return Ok(blocks);
    };
    let raw_blocks = value
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("blocks must be an array"))?;
    let mut blocks = Vec::new();
    for (index, b) in raw_blocks.iter().enumerate() {
        let b = b
            .as_object()
            .ok_or_else(|| anyhow::anyhow!("blocks[{index}] must be an object"))?;
        let text = b
            .get("text")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow::anyhow!("blocks[{index}].text must be a string"))?
            .to_owned();
        let block_type = b
            .get("type")
            .map(|value| {
                value
                    .as_str()
                    .map(ToOwned::to_owned)
                    .ok_or_else(|| anyhow::anyhow!("blocks[{index}].type must be a string"))
            })
            .transpose()?
            .unwrap_or_else(|| "paragraph".to_string());
        let level = b
            .get("level")
            .map(|value| {
                let level = value.as_u64().ok_or_else(|| {
                    anyhow::anyhow!("blocks[{index}].level must be a non-negative integer")
                })?;
                u32::try_from(level)
                    .map_err(|_| anyhow::anyhow!("blocks[{index}].level is out of range"))
            })
            .transpose()?
            .unwrap_or(1);
        match block_type.as_str() {
            "heading" => blocks.push(worldbase_docs::edit::DocBlock::Heading(text, level)),
            "paragraph" => blocks.push(worldbase_docs::edit::DocBlock::Paragraph(text)),
            "bullet" => blocks.push(worldbase_docs::edit::DocBlock::Bullet(text)),
            "bold" => blocks.push(worldbase_docs::edit::DocBlock::Bold(text)),
            other => anyhow::bail!(
                "blocks[{index}].type must be heading, paragraph, bullet, or bold (got {other})"
            ),
        }
    }
    if blocks.is_empty() {
        if let Some(content) = input["content"].as_str() {
            for para in content.split("\n\n") {
                blocks.push(worldbase_docs::edit::DocBlock::Paragraph(para.into()));
            }
        }
    }
    Ok(blocks)
}

/// input.slides = [{title, content: string[]}]
pub fn slides_from_input(input: &Value) -> Result<Vec<worldbase_docs::edit::Slide>> {
    let Some(value) = input.get("slides") else {
        return Ok(Vec::new());
    };
    let raw_slides = value
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("slides must be an array"))?;
    raw_slides
        .iter()
        .enumerate()
        .map(|(index, slide)| {
            anyhow::ensure!(slide.is_object(), "slides[{index}] must be an object");
            let title = slide
                .get("title")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow::anyhow!("slides[{index}].title must be a string"))?
                .to_string();
            let content = string_array(slide, "content")
                .map_err(|e| anyhow::anyhow!("slides[{index}].{e}"))?;
            Ok(worldbase_docs::edit::Slide { title, content })
        })
        .collect()
}

/// input.sheets = [{name, rows}] (multi-sheet) with the single-sheet
/// `rows` + `sheet_name` arguments as the fallback, mirroring doc_write.
pub fn sheets_from_input(
    input: &Value,
) -> Result<Vec<worldbase_docs::edit::Sheet<worldbase_docs::ops::CellValue>>> {
    if let Some(value) = input.get("sheets") {
        let raw_sheets = value
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("sheets must be an array"))?;
        return raw_sheets
            .iter()
            .enumerate()
            .map(|(index, sheet)| {
                anyhow::ensure!(sheet.is_object(), "sheets[{index}] must be an object");
                let name = strict_required_string(sheet, "name")?.to_string();
                let rows = xlsx_rows(sheet)?;
                Ok(worldbase_docs::edit::Sheet { name, rows })
            })
            .collect();
    }
    Ok(vec![worldbase_docs::edit::Sheet {
        name: optional_string_alias(input, &["sheet_name", "sheetName"])?
            .unwrap_or_else(|| "Sheet1".to_string()),
        rows: xlsx_rows(input)?,
    }])
}

pub struct DocDraftTool;

/// doc_draft 的修改语义说明：`ops` 为保真编辑（复制原文件后做手术，图片与
/// 样式保留）；`content/blocks/slides/sheets` 为全文重建（对含图片的文档会被
/// 标记 dataLossRisk）。修改已有文档时优先使用 ops。
#[async_trait]
impl Tool for DocDraftTool {
    fn name(&self) -> &str {
        "doc_draft"
    }
    fn description(&self) -> &str {
        "为已打开的文档生成修改草稿（不改动原文件）。修改已有 docx/pptx/xlsx 时优先使用 ops 操作列表（保留图片、表格和样式）。更新 Excel 单元格使用 xlsx_set_cell。全文重建（blocks/slides/sheets/rows）会导致原文档图片、样式以及公式丢失，仅限用户明确要求整份重做。用户可在工作区预览草稿和变更清单并决定保存到原文件或另存为副本。"
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "artifact_id": { "type": "string", "description": "目标文档的 artifact id（list_documents 可查）；与 file_path 二选一" },
                "file_path": { "type": "string", "description": "目标文档的绝对路径；尚未导入过的文件会自动导入" },
                "kind": { "type": "string", "enum": ["markdown", "text", "docx", "xlsx", "pptx"], "description": "草稿内容格式，必须与文档原格式一致" },
                "summary": { "type": "string", "description": "一句话向用户说明本次改了什么（仅展示用）" },
                "ops": {
                    "type": "array",
                    "description": "保真编辑操作列表（推荐）。与 content/blocks/slides/sheets 互斥。多条 op 按顺序应用，段落索引基于前一条应用后的状态。docx 段落索引为 0 基 document 序（含空段落，见 doc_parse 的 paragraphMetadata.docxParagraphIndex）；pptx 的 slide 为 1 基页码、paragraphIndex 为页内 0 基 a:p 序（见 doc_parse 的 paragraphItems）。",
                    "items": {
                        "type": "object",
                        "properties": {
                            "op": { "type": "string", "enum": [
                                "docx_replace_text", "docx_insert_paragraph_after", "docx_delete_paragraph", "docx_insert_image",
                                "pptx_replace_text", "pptx_insert_image", "pptx_insert_slide_after", "pptx_delete_slide",
                                "xlsx_set_cell"
                            ] },
                            "sheet": { "type": "string", "description": "xlsx_set_cell：实际工作表名称，见 doc_parse 的 sheets[].name" },
                            "address": { "type": "string", "description": "xlsx_set_cell：A1 格式的单元格地址，例如 B3。参考 doc_parse 的 startRow、startColumn（1 基）。若 sparse 为 true，rows 各行为 [地址, 值]" },
                            "value": { "type": ["string", "number", "boolean", "null"], "description": "xlsx_set_cell：文字、数值、布尔值或 null（清空），与 formula 二选一。字符串按原文写入" },
                            "formula": { "type": "string", "description": "xlsx_set_cell：不含开头等号的公式，如 SUM(B2:B8)，打开 Excel 时重算" },
                            "paragraphIndex": { "type": "integer", "description": "docx：0 基段落索引；insert_paragraph_after 传 -1 表示追加到文末" },
                            "slide": { "type": "integer", "description": "pptx：1 基页码（演示顺序）" },
                            "index": { "type": "integer", "description": "pptx_insert_slide_after：0=插到最前，N=插到第 N 页之后；pptx_delete_slide：1 基页码" },
                            "afterText": { "type": "string", "description": "replace 后的新文本" },
                            "expectBefore": { "type": "string", "description": "可选锚文本：目标段落当前内容需包含它，防改错位置" },
                            "text": { "type": "string", "description": "插入的段落文本" },
                            "heading": { "type": "boolean", "description": "docx_insert_paragraph_after：作为标题插入" },
                            "level": { "type": "integer", "description": "heading 层级，默认 1" },
                            "bold": { "type": "boolean", "description": "docx_insert_paragraph_after：加粗" },
                            "bullet": { "type": "boolean", "description": "docx_insert_paragraph_after：列表项" },
                            "image_path": { "type": "string", "description": "要插入的本地 PNG/JPEG 图片绝对路径" },
                            "widthInches": { "type": "number", "description": "插图宽度（英寸），docx 默认 4、pptx 默认 4" },
                            "title": { "type": "string", "description": "pptx_insert_slide_after：新页标题" },
                            "content": { "type": "array", "items": { "type": "string" }, "description": "pptx_insert_slide_after：新页正文行" }
                        },
                        "required": ["op"]
                    }
                },
                "content": { "type": "string", "description": "markdown/text 全文内容（全文重建模式）" },
                "blocks": {
                    "type": "array",
                    "description": "docx 文档块（全文重建模式，图片会丢失）；type 可为 heading、paragraph、bullet 或 bold",
                    "items": {
                        "type": "object",
                        "properties": {
                            "type": { "type": "string", "enum": ["heading", "paragraph", "bullet", "bold"] },
                            "text": { "type": "string" },
                            "level": { "type": "integer", "description": "heading 层级，默认 1" }
                        },
                        "required": ["text"]
                    }
                },
                "rows": { "type": "array", "items": { "type": "array" }, "description": "xlsx 单表行数据（无 sheets 时生效）" },
                "sheet_name": { "type": "string", "description": "xlsx 单表名称，默认 Sheet1" },
                "sheets": {
                    "type": "array",
                    "description": "xlsx 多表内容（全文重建模式）",
                    "items": {
                        "type": "object",
                        "properties": {
                            "name": { "type": "string" },
                            "rows": { "type": "array", "items": { "type": "array" } }
                        },
                        "required": ["name", "rows"]
                    }
                },
                "slides": {
                    "type": "array",
                    "description": "pptx 幻灯片内容（全文重建模式，原图片会丢失；仅当用户明确要求整份重做 PPT 时使用）",
                    "items": {
                        "type": "object",
                        "properties": {
                            "title": { "type": "string" },
                            "content": { "type": "array", "items": { "type": "string" } }
                        },
                        "required": ["title"]
                    }
                }
            },
            "required": ["kind"]
        })
    }
    fn domain(&self) -> &str {
        "core"
    }
    fn electron_native(&self) -> bool {
        true
    }
    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let artifact_id = optional_string_alias(&input, &["artifact_id", "artifactId"])?;
        let file_path = optional_string_alias(&input, &["file_path", "filePath"])?;
        if let Some(target) = file_path.as_deref() {
            crate::work_file_guard::assert_document_target(target)?;
        }
        let kind = strict_required_string(&input, "kind")?;
        let summary = optional_string_alias(&input, &["summary"])?;

        let has_full_text = ["content", "blocks", "slides", "sheets", "rows"]
            .iter()
            .any(|key| {
                input
                    .get(key)
                    .map(|value| !value.is_null())
                    .unwrap_or(false)
            });
        let ops = office_ops_from_input(&input)?;

        let content = if !ops.is_empty() {
            anyhow::ensure!(
                !has_full_text,
                "ops 与 content/blocks/slides/sheets 不能同时提供；修改已有文档请只用 ops"
            );
            crate::document_artifacts::DraftContent::OfficeOps(ops)
        } else {
            match kind {
                "markdown" => {
                    let body = strict_required_string(&input, "content")?;
                    crate::document_artifacts::DraftContent::Text {
                        kind: "md",
                        body: body.to_string(),
                    }
                }
                "text" => {
                    let body = strict_required_string(&input, "content")?;
                    crate::document_artifacts::DraftContent::Text {
                        kind: "text",
                        body: body.to_string(),
                    }
                }
                "docx" => crate::document_artifacts::DraftContent::Docx(blocks_from_input(&input)?),
                "xlsx" => crate::document_artifacts::DraftContent::Xlsx(sheets_from_input(&input)?),
                "pptx" => crate::document_artifacts::DraftContent::Pptx(slides_from_input(&input)?),
                other => anyhow::bail!("unsupported doc draft kind: {other}"),
            }
        };

        let staged = crate::document_artifacts::stage_document_draft(
            &services.workspace,
            artifact_id.as_deref(),
            file_path.as_deref(),
            content,
            summary,
        )?;

        // Notify the desktop workspace so the tab switches to the draft
        // preview immediately. The host channel carries absolute paths; a
        // missed notification is non-fatal (the user can still apply later),
        // but it is surfaced to the model and logged instead of being silent.
        let stream = services.current_stream.lock().unwrap().clone();
        let notification = json!({
            "artifactId": staged.get("artifactId"),
            "filePath": staged.get("filePath"),
            "draftPath": staged.get("draftPath"),
            "fileType": staged.get("fileType"),
            "sourceSha256": staged.get("sourceSha256"),
            "createdAt": staged.get("createdAt"),
            "changes": staged.get("changes"),
            "dataLossRisk": staged.get("dataLossRisk"),
            "summary": staged.get("summary"),
        });
        let notified = match services
            .host
            .request(
                &stream,
                "document.draftStaged",
                notification,
                std::time::Duration::from_secs(15),
            )
            .await
        {
            Ok(_) => true,
            Err(error) => {
                tracing::warn!(?error, "document.draftStaged notification failed");
                false
            }
        };

        let mut result = json!({
            "success": true,
            "artifactId": staged.get("artifactId"),
            "draftPath": staged.get("draftPath"),
            "fileType": staged.get("fileType"),
            "notified": notified,
            "changes": staged.get("changes"),
            "dataLossRisk": staged.get("dataLossRisk"),
            "note": if notified {
                "修改草稿已生成，工作区已切换到草稿预览。等待用户决定保存到原文件或另存为，请勿直接覆写原文件。"
            } else {
                "修改草稿已生成，但工作区通知未送达（用户稍后仍可在文档页看到草稿）。请勿直接覆写原文件。"
            }
        });
        if staged
            .get("dataLossRisk")
            .map(|value| !value.is_null())
            .unwrap_or(false)
        {
            if let Some(object) = result.as_object_mut() {
                object.insert(
                    "warning".into(),
                    json!("全文重建可能丢失样式、公式、图片或图表。修改原文档请改用 ops，重建时请说明损失。"),
                );
            }
        }
        Ok(result)
    }
}

/// input.ops → OfficeOp（字段别名与 -1 追加语义在此归一）。
pub fn office_ops_from_input(input: &Value) -> Result<Vec<worldbase_docs::ops::OfficeOp>> {
    let Some(raw_ops) = input.get("ops").filter(|value| !value.is_null()) else {
        return Ok(Vec::new());
    };
    let raw_ops = raw_ops
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("ops must be an array"))?;
    raw_ops
        .iter()
        .enumerate()
        .map(|(index, value)| {
            let op = value
                .as_object()
                .ok_or_else(|| anyhow::anyhow!("ops[{index}] must be an object"))?;
            let kind = op
                .get("op")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow::anyhow!("ops[{index}].op is required"))?;

            let paragraph_index = |keys: &[&str]| -> Result<usize> {
                for key in keys {
                    if let Some(value) = op.get(*key) {
                        let number = value
                            .as_i64()
                            .ok_or_else(|| anyhow::anyhow!("ops[{index}].{key} must be an integer"))?;
                        return Ok(if number < 0 {
                            usize::MAX
                        } else {
                            usize::try_from(number)
                                .map_err(|_| anyhow::anyhow!("ops[{index}].{key} is out of range"))?
                        });
                    }
                }
                anyhow::bail!("ops[{index}] missing paragraphIndex")
            };
            let slide_number = |keys: &[&str]| -> Result<u32> {
                for key in keys {
                    if let Some(value) = op.get(*key) {
                        let number = value
                            .as_u64()
                            .ok_or_else(|| anyhow::anyhow!("ops[{index}].{key} must be a positive integer"))?;
                        return Ok(u32::try_from(number)
                            .map_err(|_| anyhow::anyhow!("ops[{index}].{key} is out of range"))?);
                    }
                }
                anyhow::bail!("ops[{index}] missing {keys:?}")
            };
            let text = |keys: &[&str]| -> Result<String> {
                for key in keys {
                    if let Some(value) = op.get(*key) {
                        return value
                            .as_str()
                            .map(ToOwned::to_owned)
                            .ok_or_else(|| anyhow::anyhow!("ops[{index}].{key} must be a string"));
                    }
                }
                anyhow::bail!("ops[{index}] missing {keys:?}")
            };
            let optional_text = |keys: &[&str]| -> Result<Option<String>> {
                for key in keys {
                    if op.get(*key).map(|value| !value.is_null()).unwrap_or(false) {
                        return Ok(Some(text(&[key])?));
                    }
                }
                Ok(None)
            };
            let optional_number = |keys: &[&str]| -> Result<Option<f64>> {
                for key in keys {
                    if let Some(value) = op.get(*key) {
                        return value
                            .as_f64()
                            .map(Some)
                            .ok_or_else(|| anyhow::anyhow!("ops[{index}].{key} must be a number"));
                    }
                }
                Ok(None)
            };
            let image_path = |keys: &[&str]| -> Result<std::path::PathBuf> {
                Ok(std::path::PathBuf::from(text(keys)?))
            };
            let string_array = |keys: &[&str]| -> Result<Vec<String>> {
                for key in keys {
                    if let Some(value) = op.get(*key) {
                        return value
                            .as_array()
                            .map(|values| {
                                values
                                    .iter()
                                    .map(|item| match item {
                                        Value::String(text) => text.clone(),
                                        Value::Null => String::new(),
                                        other => other.to_string(),
                                    })
                                    .collect()
                            })
                            .ok_or_else(|| anyhow::anyhow!("ops[{index}].{key} must be a string array"));
                    }
                }
                Ok(Vec::new())
            };

            match kind {
                "docx_replace_text" => Ok(worldbase_docs::ops::OfficeOp::DocxReplaceText {
                    paragraph_index: paragraph_index(&["paragraphIndex", "paragraph_index"])?,
                    after_text: text(&["afterText", "after_text", "text"])?,
                    expect_before: optional_text(&["expectBefore", "expect_before"])?,
                }),
                "docx_insert_paragraph_after" => {
                    let style = if op.get("heading").and_then(Value::as_bool).unwrap_or(false) {
                        worldbase_docs::ops::ParagraphStyle::Heading(
                            op.get("level").and_then(Value::as_u64).unwrap_or(1).min(6) as u32,
                        )
                    } else if op.get("bullet").and_then(Value::as_bool).unwrap_or(false) {
                        worldbase_docs::ops::ParagraphStyle::Bullet
                    } else if op.get("bold").and_then(Value::as_bool).unwrap_or(false) {
                        worldbase_docs::ops::ParagraphStyle::Bold
                    } else {
                        worldbase_docs::ops::ParagraphStyle::Plain
                    };
                    Ok(worldbase_docs::ops::OfficeOp::DocxInsertParagraphAfter {
                        paragraph_index: paragraph_index(&["paragraphIndex", "paragraph_index"])?,
                        text: text(&["text"])?,
                        style,
                    })
                }
                "docx_delete_paragraph" => Ok(worldbase_docs::ops::OfficeOp::DocxDeleteParagraph {
                    paragraph_index: paragraph_index(&["paragraphIndex", "paragraph_index"])?,
                }),
                "docx_insert_image" => Ok(worldbase_docs::ops::OfficeOp::DocxInsertImage {
                    paragraph_index: paragraph_index(&["paragraphIndex", "paragraph_index"])?,
                    image_path: image_path(&["image_path", "imagePath", "path"])?,
                    width_inches: optional_number(&["widthInches", "width_inches"])?,
                }),
                "pptx_replace_text" => Ok(worldbase_docs::ops::OfficeOp::PptxReplaceText {
                    slide: slide_number(&["slide", "slideIndex", "slide_index"])?,
                    paragraph_index: paragraph_index(&["paragraphIndex", "paragraph_index"])?,
                    after_text: text(&["afterText", "after_text", "text"])?,
                    expect_before: optional_text(&["expectBefore", "expect_before"])?,
                }),
                "pptx_insert_image" => Ok(worldbase_docs::ops::OfficeOp::PptxInsertImage {
                    slide: slide_number(&["slide", "slideIndex", "slide_index"])?,
                    image_path: image_path(&["image_path", "imagePath", "path"])?,
                    width_inches: optional_number(&["widthInches", "width_inches"])?,
                }),
                "pptx_insert_slide_after" => Ok(worldbase_docs::ops::OfficeOp::PptxInsertSlideAfter {
                    index: slide_number(&["index"])?,
                    title: op
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    content: string_array(&["content"])?,
                }),
                "pptx_delete_slide" => Ok(worldbase_docs::ops::OfficeOp::PptxDeleteSlide {
                    index: slide_number(&["index", "slide"])?,
                }),
                "xlsx_set_cell" => {
                    use worldbase_docs::ops::{CellValue, OfficeOp};
                    let value = match (op.get("value"), op.get("formula")) {
                        (None, Some(Value::String(formula))) => CellValue::Formula(formula.clone()),
                        (Some(Value::String(text)), None) => CellValue::Text(text.clone()),
                        (Some(Value::Number(number)), None) => CellValue::Number(number.clone()),
                        (Some(Value::Bool(boolean)), None) => CellValue::Boolean(*boolean),
                        (Some(Value::Null), None) => CellValue::Empty,
                        _ => anyhow::bail!("ops[{index}] 需要 value（文字、数值、布尔值或 null）或 formula（字符串），二选一"),
                    };
                    Ok(OfficeOp::XlsxSetCell {
                        sheet: text(&["sheet"])?,
                        address: text(&["address"])?.to_ascii_uppercase(),
                        value,
                    })
                }
                other => anyhow::bail!(
                    "ops[{index}].op 不支持: {other}（可用 docx_replace_text / docx_insert_paragraph_after / docx_delete_paragraph / docx_insert_image / pptx_replace_text / pptx_insert_image / pptx_insert_slide_after / pptx_delete_slide / xlsx_set_cell）"
                ),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compat_tools::LocalWriteFileTool;
    use std::path::Path;

    #[test]
    fn repeated_empty_titles_need_confirmation_before_publishing() {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("slides.pptx");
        let mut input = json!({"slides":[{"title":" A "},{"title":"B","content":["one"]},
            {"title":"A","content":["  "]}]});
        let err = create_office_document(&target, "pptx", &input).unwrap_err();
        assert!(err.to_string().contains("expected_slide_count"));
        assert!(!target.exists());
        for malformed in [
            json!({"title":"A","content":[],"paragraphs":["lost"]}),
            json!({"title":"A","content":["keep"],"body":"lost"}),
        ] {
            let data = json!({"expected_slide_count":1,"slides":[malformed]});
            assert!(create_office_document(&target, "pptx", &data).is_err());
            assert!(!target.exists());
        }
        input["expected_slide_count"] = json!(3);
        create_office_document(&target, "pptx", &input).unwrap();
        let mut receipt = json!({});
        add_slide_counts(&mut receipt, &input);
        assert_eq!(receipt, json!({"slide_count":3,"body_paragraph_count":1}));
        let sections = json!({"slides":[{"title":"A"},
            {"title":"A","content":["one","two"]},{"title":"A","content":["three"]}]});
        assert_eq!(new_slides(&sections).unwrap().len(), 3);
    }

    #[test]
    fn preflight_catches_extra_pages_without_losing_intentional_title_slides() {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("plan.pptx");
        let mut input = json!({"slides":[{"title":"A"},{"title":"A","content":["detail"]}]});
        for invalid in [
            json!(1),
            json!(3),
            json!(2.5),
            json!(-1),
            json!(0),
            json!("2"),
        ] {
            input["expected_slide_count"] = invalid;
            assert!(create_office_document(&target, "pptx", &input).is_err());
            assert!(!target.exists());
        }
        input["expected_slide_count"] = json!(2);
        create_office_document(&target, "pptx", &input).unwrap();
        let parsed = worldbase_docs::parse_file(&target).unwrap();
        assert_eq!(parsed["items"].as_array().unwrap().len(), 2);
        assert_eq!(
            new_slides(&json!({"slides":[{"title":"Only"}]}))
                .unwrap()
                .len(),
            1
        );
    }

    #[tokio::test]
    async fn an_agent_must_supply_the_body_or_confirm_an_all_title_deck() {
        let temp = tempfile::tempdir().unwrap();
        let services = e2e_services(temp.path());
        let target = services.workspace.join("cover.pptx");
        let input = json!({"kind":"pptx","path":"cover.pptx","expected_slide_count":1,
            "slides":[{"title":"Agenda","content":["  "]}]});
        let err = DocWriteTool
            .execute(input.clone(), &services)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("expected_body_paragraph_count"));
        assert!(!target.exists());
        for count in [json!(1), json!(-1), json!(0.5), json!("0"), Value::Null] {
            let mut wrong = input.clone();
            wrong["expected_body_paragraph_count"] = count;
            assert!(DocWriteTool.execute(wrong, &services).await.is_err());
            assert!(!target.exists());
        }
        let mut confirmed = input;
        confirmed["expected_body_paragraph_count"] = json!(0);
        confirmed["slides"] = json!([{"title":"Agenda"}]);
        let receipt = DocWriteTool.execute(confirmed, &services).await.unwrap();
        assert_eq!(receipt["body_paragraph_count"], 0);
        assert_eq!(receipt["readback_checked"], true);
        assert_eq!(
            worldbase_docs::parse_file(&target).unwrap()["items"][0]["paragraphs"],
            json!(["Agenda"])
        );
        let mut full = json!({"expected_body_paragraph_count":2,"slides":[
            {"title":"Cover"}, {"title":"Details","content":["Line A\nLine B"," "]}]});
        assert!(new_slides(&full).is_ok());
        full["slides"][1]["subtitle"] = json!("lost");
        assert!(new_slides(&full).is_err());
    }

    #[test]
    fn explicit_repeated_rows_and_typed_headers_can_be_written_as_a_matrix() {
        use worldbase_docs::ops::CellValue;
        let data = json!({"rows":[["key",true],["key",true]]});
        let rows = local_sheet_rows(&data).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0], rows[1]);
        assert_eq!(rows[0][1], CellValue::Boolean(true));
    }

    #[tokio::test]
    async fn electron_document_tools_keep_workspace_and_permission_checks() {
        let mut caps = worldbase_protocol::types::Capabilities::desktop();
        caps.platform = "electron".into();
        let tools = crate::filter_tools(&crate::builtin_tools(), &caps);
        let temp = tempfile::tempdir().unwrap();
        let services = e2e_services(temp.path());
        let outside = temp.path().join("outside.docx");
        for (name, permission) in [("doc_parse", "allow"), ("doc_write", "ask")] {
            let tool = tools.iter().find(|tool| tool.name() == name).unwrap();
            assert!(tool.electron_native());
            assert_eq!(tool.permission(), permission);
            let error = tool
                .execute(json!({"path": outside, "kind": "docx"}), &services)
                .await
                .unwrap_err();
            assert!(error.to_string().contains("escapes workspace"));
            assert!(!outside.exists());
        }
    }

    #[test]
    fn doc_write_schema_advertises_format_specific_fields() {
        let schema = DocWriteTool.input_schema();
        let properties = schema["properties"]
            .as_object()
            .expect("doc_write properties");
        assert!(properties.contains_key("sheet_name"));
        assert!(properties.contains_key("blocks"));
        assert!(properties["kind"]["enum"]
            .as_array()
            .unwrap()
            .contains(&json!("pptx")));
        assert!(properties.contains_key("slides"));
        assert_eq!(
            properties["blocks"]["items"]["properties"]["type"]["enum"],
            json!(["heading", "paragraph", "bullet", "bold"])
        );
    }

    #[tokio::test]
    async fn doc_write_preserves_excel_types_and_produces_readable_slides() {
        let temp = tempfile::tempdir().unwrap();
        let services = e2e_services(temp.path());
        let rows = json!([
            ["名称", "数量", "价格", "启用", "备注", "编号", "原文"],
            ["苹果", 0, 2.75, false, null, "001", "=1+2"],
            ["梨", -3, 4.5, true, "A & B", "002", "备注"]
        ]);
        DocWriteTool
            .execute(
                json!({"path": "inventory.xlsx", "kind": "xlsx", "sheetName": "库存", "rows": rows}),
                &services,
            )
            .await
            .unwrap();
        let book = worldbase_docs::parse_file(&services.workspace.join("inventory.xlsx")).unwrap();
        assert_eq!(book["sheets"][0]["name"], "库存");
        assert_eq!(book["sheets"][0]["rows"], rows);
        DocWriteTool
            .execute(
                json!({"path":"multi.xlsx","kind":"xlsx","sheets":[
                    {"name":"A","rows":rows}, {"name":"B","rows":[[false,3.5]]}
                ]}),
                &services,
            )
            .await
            .unwrap();
        let multi = worldbase_docs::parse_file(&services.workspace.join("multi.xlsx")).unwrap();
        assert_eq!(multi["sheets"][1]["rows"], json!([[false, 3.5]]));
        let deck = json!({
            "path": "inventory.pptx", "kind": "pptx",
            "slides": [
                { "title": "库存 & 销售", "content": ["第一行", "第二行"] },
                { "title": "下一步" }
            ]
        });
        DocWriteTool.execute(deck.clone(), &services).await.unwrap();
        let presentation =
            worldbase_docs::parse_file(&services.workspace.join("inventory.pptx")).unwrap();
        assert_eq!(presentation["slides"], 2);
        assert_eq!(
            presentation["items"][0]["paragraphs"],
            json!(["库存 & 销售", "第一行", "第二行"])
        );
        assert_eq!(presentation["items"][1]["paragraphs"], json!(["下一步"]));
        assert!(DocWriteTool.execute(deck, &services).await.is_err());
    }

    #[test]
    fn doc_draft_schema_advertises_target_and_formats() {
        let schema = DocDraftTool.input_schema();
        let properties = schema["properties"]
            .as_object()
            .expect("doc_draft properties");
        assert!(properties.contains_key("artifact_id"));
        assert!(properties.contains_key("file_path"));
        assert!(properties.contains_key("ops"), "fidelity ops list exposed");
        assert!(properties.contains_key("summary"));
        assert_eq!(
            properties["kind"]["enum"],
            json!(["markdown", "text", "docx", "xlsx", "pptx"])
        );
        assert!(properties.contains_key("sheets"));
        assert!(properties.contains_key("slides"));
    }

    #[test]
    fn doc_draft_ops_parsing_normalizes_aliases() {
        let ops = office_ops_from_input(&json!({
            "ops": [
                { "op": "pptx_replace_text", "slide": 2, "paragraphIndex": 3, "afterText": "新文案", "expectBefore": "旧文案" },
                { "op": "docx_insert_paragraph_after", "paragraphIndex": -1, "text": "追加段", "heading": true, "level": 2 },
                { "op": "pptx_delete_slide", "index": 4 },
                { "op": "docx_insert_image", "paragraphIndex": 7, "imagePath": "/tmp/a.png", "widthInches": 3.5 }
            ]
        }))
        .unwrap();
        assert_eq!(ops.len(), 4);
        assert_eq!(
            ops[0],
            worldbase_docs::ops::OfficeOp::PptxReplaceText {
                slide: 2,
                paragraph_index: 3,
                after_text: "新文案".into(),
                expect_before: Some("旧文案".into()),
            }
        );
        assert_eq!(
            ops[1],
            worldbase_docs::ops::OfficeOp::DocxInsertParagraphAfter {
                paragraph_index: usize::MAX,
                text: "追加段".into(),
                style: worldbase_docs::ops::ParagraphStyle::Heading(2),
            }
        );
        assert_eq!(
            ops[2],
            worldbase_docs::ops::OfficeOp::PptxDeleteSlide { index: 4 }
        );
        match &ops[3] {
            worldbase_docs::ops::OfficeOp::DocxInsertImage {
                paragraph_index,
                image_path,
                width_inches,
            } => {
                assert_eq!(*paragraph_index, 7);
                assert_eq!(image_path, &std::path::PathBuf::from("/tmp/a.png"));
                assert_eq!(*width_inches, Some(3.5));
            }
            other => panic!("unexpected op: {other:?}"),
        }
    }

    #[test]
    fn doc_draft_rejects_unknown_ops_and_mixed_content() {
        assert!(office_ops_from_input(&json!({
            "ops": [{ "op": "pptx_set_theme" }]
        }))
        .is_err());

        // ops 与全文内容互斥的校验发生在 execute；这里验证解析层不吞错。
        assert!(office_ops_from_input(&json!({
            "ops": [{ "op": "docx_replace_text" }]
        }))
        .is_err());
    }

    // -------------------------------------------------------------------
    // Tool-level E2E：doc_draft ops 全链路 + 直写守卫
    // -------------------------------------------------------------------

    const TINY_PNG: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F,
        0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x62, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];

    fn e2e_services(root: &Path) -> ToolServices {
        use std::sync::Arc;
        let workspace = root.join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let store = Arc::new(worldbase_memory::Store::open(&root.join("store.sqlite")).unwrap());
        ToolServices {
            host: Arc::new(crate::host_bridge::HostBridge::new()),
            current_stream: Arc::new(std::sync::Mutex::new(String::new())),
            abort: None,
            workspace,
            folder_workspace: None,
            target_project_id: None,
            created_project_id: Arc::new(std::sync::Mutex::new(None)),
            allowed_mcp_server_ids: None,
            todo_items: Arc::new(std::sync::Mutex::new(Vec::new())),
            read_files: Arc::new(std::sync::Mutex::new(std::collections::HashSet::new())),
            visible_tool_catalog: None,
            catalog_runtime: None,
            conversation_id: None,
            cross_conversation_recall: false,
            allowed_project_ids: None,
            store: store.clone(),
            memory_queue: None,
            memory_scopes: Vec::new(),
            skills: Arc::new(worldbase_skills::SkillRegistry::new(vec![])),
            scheduler: Arc::new(worldbase_scheduler::Scheduler::new(store)),
            mcp: Arc::new(worldbase_mcp_client::McpManager::default()),
            projects: Arc::new(worldbase_project_runtime::ProjectRuntime::new(
                root.join("projects"),
            )),
            group_collaboration: None,
            subagent_runtime: None,
            plugins: None,
        }
    }

    /// 含图两页 pptx（slide2 带图片与双 run 段落）。
    fn write_media_pptx(path: &Path) {
        use std::io::Write as _;
        let file = std::fs::File::create(path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let options: zip::write::SimpleFileOptions = zip::write::SimpleFileOptions::default();
        for (name, content) in [
            ("[Content_Types].xml", "<?xml version=\"1.0\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Default Extension=\"png\" ContentType=\"image/png\"/><Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/><Override PartName=\"/ppt/slides/slide1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slide+xml\"/><Override PartName=\"/ppt/slides/slide2.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slide+xml\"/></Types>"),
            ("ppt/presentation.xml", "<?xml version=\"1.0\"?><p:presentation xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\"><p:sldIdLst><p:sldId id=\"256\" r:id=\"rId2\"/><p:sldId id=\"257\" r:id=\"rId3\"/></p:sldIdLst><p:sldSz cx=\"12192000\" cy=\"6858000\"/></p:presentation>"),
            ("ppt/_rels/presentation.xml.rels", "<?xml version=\"1.0\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster\" Target=\"slideMasters/slideMaster1.xml\"/><Relationship Id=\"rId2\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide\" Target=\"slides/slide1.xml\"/><Relationship Id=\"rId3\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide\" Target=\"slides/slide2.xml\"/></Relationships>"),
            ("ppt/slides/slide1.xml", "<?xml version=\"1.0\"?><p:sld xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\"><p:cSld><p:spTree><a:p><a:r><a:t>封面</a:t></a:r></a:p></p:spTree></p:cSld></p:sld>"),
            ("ppt/slides/slide2.xml", concat!(
                "<?xml version=\"1.0\"?><p:sld xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\">",
                "<p:cSld><p:spTree><p:pic><p:blipFill><a:blip r:embed=\"rId1\"/></p:blipFill></p:pic>",
                "<a:p><a:r><a:t>第二页 </a:t></a:r><a:r><a:t>原文</a:t></a:r></a:p></p:spTree></p:cSld></p:sld>")),
            ("ppt/slides/_rels/slide2.xml.rels", "<?xml version=\"1.0\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/image\" Target=\"../media/image1.png\"/></Relationships>"),
        ] {
            zip.start_file(name, options).unwrap();
            zip.write_all(content.as_bytes()).unwrap();
        }
        zip.start_file("ppt/media/image1.png", options).unwrap();
        zip.write_all(TINY_PNG).unwrap();
        zip.finish().unwrap();
    }

    #[tokio::test]
    async fn doc_draft_rejects_code_targets_with_coding_tool_guidance() {
        let temp = tempfile::tempdir().unwrap();
        let tool_services = e2e_services(temp.path());
        let source = tool_services.workspace.join("src/main.ts");

        let error = DocDraftTool
            .execute(
                json!({
                    "file_path": source.to_str().unwrap(),
                    "kind": "markdown",
                    "content": "# not a document"
                }),
                &tool_services,
            )
            .await
            .unwrap_err();
        let message = error.to_string();
        assert!(message.contains("coding_edit"), "{message}");
        assert!(message.contains("coding_apply"), "{message}");
    }

    #[tokio::test]
    async fn doc_draft_xlsx_edits_round_trip_through_copy_and_apply() {
        use crate::document_artifacts::{
            apply_document_draft, edit_source_state, save_document_draft_as, stage_office_edits,
        };
        let temp = tempfile::tempdir().unwrap();
        let services = e2e_services(temp.path());
        let workspace = &services.workspace;
        let source = workspace.join("sales.xlsx");
        let copy = workspace.join("sales-copy.xlsx");
        worldbase_docs::edit::write_xlsx(
            &source,
            &[
                worldbase_docs::edit::Sheet {
                    name: "汇总".into(),
                    rows: vec![],
                },
                worldbase_docs::edit::Sheet {
                    name: "明细".into(),
                    rows: vec![vec!["旧名称".into(), "3".into()]],
                },
            ],
        )
        .unwrap();
        let original = std::fs::read(&source).unwrap();
        let input = json!({
            "file_path": source, "kind": "xlsx",
            "ops": [
                { "op": "xlsx_set_cell", "sheet": "明细", "address": "a1", "value": "新名称" },
                { "op": "xlsx_set_cell", "sheet": "明细", "address": "B1", "value": 6.5 },
                { "op": "xlsx_set_cell", "sheet": "明细", "address": "C1", "formula": "B1*2" },
                { "op": "xlsx_set_cell", "sheet": "汇总", "address": "B7", "value": true }
            ]
        });
        let result = DocDraftTool
            .execute(input.clone(), &services)
            .await
            .unwrap();
        let id = result["artifactId"].as_str().unwrap();
        assert_eq!(result["changes"]["counts"]["total"], 4);
        let first = &result["changes"]["items"][0];
        assert_eq!(first["sheet"], "明细");
        assert_eq!(first["address"], "A1");
        assert_eq!(first["pageIndex"], 2);
        assert_eq!(first["before"], "旧名称");
        assert_eq!(first["after"], "新名称");
        assert_eq!(result["changes"]["items"][2]["after"], "=B1*2");
        save_document_draft_as(workspace, id, &copy).unwrap();
        let parsed = worldbase_docs::parse_file(&copy).unwrap();
        assert_eq!(parsed["sheets"][0]["startRow"], 7);
        assert_eq!(parsed["sheets"][0]["startColumn"], 2);
        assert_eq!(parsed["sheets"][0]["rows"][0][0], true);
        assert_eq!(
            parsed["sheets"][1]["rows"][0],
            json!(["新名称", 6.5, "=B1*2"])
        );
        assert_eq!(std::fs::read(&source).unwrap(), original);

        let state = edit_source_state(workspace, id).unwrap();
        let hash = state["sha256"].as_str().unwrap();
        let ops = office_ops_from_input(&input).unwrap();
        let draft = stage_office_edits(workspace, source.to_str().unwrap(), hash, ops).unwrap();
        assert_eq!(draft["manual"], true);
        let saved = apply_document_draft(workspace, id, Some(hash)).unwrap();
        assert_eq!(
            std::fs::read(workspace.join(saved["backupPath"].as_str().unwrap())).unwrap(),
            original
        );
        assert_eq!(worldbase_docs::parse_file(&source).unwrap(), parsed);
    }

    #[test]
    fn doc_draft_rejects_ambiguous_or_missing_cell_values() {
        for fields in [
            json!({}),
            json!({"value": 1, "formula": "A1"}),
            json!({"value": []}),
            json!({"formula": false}),
        ] {
            let mut op = json!({"op": "xlsx_set_cell", "sheet": "Sheet1", "address": "A1"});
            op.as_object_mut()
                .unwrap()
                .extend(fields.as_object().unwrap().clone());
            assert!(office_ops_from_input(&json!({"ops": [op]})).is_err());
        }
    }

    #[tokio::test]
    async fn doc_draft_pptx_ops_end_to_end_preserves_media() {
        let temp = tempfile::tempdir().unwrap();
        let tool_services = e2e_services(temp.path());
        let workspace = tool_services.workspace.clone();
        let source = workspace.join("deck.pptx");
        write_media_pptx(&source);

        // 尚未导入过的文件：doc_draft 应自动导入并完成 ops 草稿。
        let result = DocDraftTool
            .execute(
                json!({
                    "file_path": source.to_str().unwrap(),
                    "kind": "pptx",
                    "summary": "改第 2 页标题",
                    "ops": [
                        { "op": "pptx_replace_text", "slide": 2, "paragraphIndex": 0, "afterText": "第二页改写", "expectBefore": "第二页" }
                    ]
                }),
                &tool_services,
            )
            .await
            .unwrap();

        assert_eq!(result["success"], true);
        assert_eq!(result["changes"]["counts"]["modified"], 1);
        assert!(
            result["dataLossRisk"].is_null(),
            "ops drafts never lose media"
        );
        assert_eq!(result["notified"], false, "fixture host bridge is unwired");
        assert!(
            result["note"].as_str().unwrap().contains("未送达")
                || result["note"].as_str().unwrap().contains("草稿")
        );

        let draft_path = std::path::PathBuf::from(result["draftPath"].as_str().unwrap());
        assert!(draft_path.is_file());
        assert_eq!(
            worldbase_docs::ops::count_media_parts(&draft_path).unwrap(),
            1,
            "media survives into the ops draft"
        );

        let parsed = worldbase_docs::parse_file(&draft_path).unwrap();
        assert_eq!(parsed["items"][1]["paragraphs"][0], json!("第二页改写"));

        // 原文件未被触碰。
        assert_eq!(worldbase_docs::ops::count_media_parts(&source).unwrap(), 1);
        let source_parsed = worldbase_docs::parse_file(&source).unwrap();
        assert_eq!(
            source_parsed["items"][1]["paragraphs"][0],
            json!("第二页 原文")
        );

        // getDocumentDraft 链路（渲染层补拉路径）能取回带 changes 的记录。
        let record =
            crate::document_artifacts::get_document_draft(&workspace, source.to_str().unwrap())
                .unwrap();
        assert_eq!(record["changes"]["counts"]["modified"], 1);
    }

    #[tokio::test]
    async fn local_write_file_refuses_existing_office_document() {
        let temp = tempfile::tempdir().unwrap();
        let tool_services = e2e_services(temp.path());
        let source = tool_services.workspace.join("deck.pptx");
        write_media_pptx(&source);

        let blocked = LocalWriteFileTool
            .execute(
                json!({
                    "file_path": source.to_str().unwrap(),
                    "office_data": { "type": "pptx", "slides": [{ "title": "重建", "content": ["全文重建"] }] }
                }),
                &tool_services,
            )
            .await;
        let message = format!("{}", blocked.unwrap_err());
        assert!(
            message.contains("doc_draft"),
            "guidance to doc_draft: {message}"
        );
    }
}
