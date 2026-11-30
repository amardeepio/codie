//! A [`Tool`] backed by an MCP server, including name sanitization and
//! protocol-to-core result mapping.

use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use codie_core::{Content, ExecutionMode, Tool, ToolCall, ToolContext, ToolProgress, ToolResult};
use rmcp::model::{CallToolResult, ContentBlock, ResourceContents, Tool as RemoteTool};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;

use crate::client::{Connection, McpError};

/// Maximum wire-name length accepted by providers.
pub const MAX_WIRE_NAME: usize = 64;

/// Builds a deterministic Codie wire name for a remote MCP tool.
///
/// Names are lowercase, limited to `[a-z0-9_]`, and capped at 64 characters.
/// Long names keep a stable hash suffix so two different tools never collapse
/// onto the same name.
#[must_use]
pub fn wire_name(server: &str, tool: &str) -> String {
    let candidate = format!("mcp__{}__{}", sanitize(server), sanitize(tool));
    if candidate.len() <= MAX_WIRE_NAME {
        return candidate;
    }
    let digest = Sha256::digest(candidate.as_bytes());
    let hash = digest
        .iter()
        .take(4)
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    let keep = MAX_WIRE_NAME - hash.len() - 2;
    let mut prefix = candidate[..keep].to_owned();
    while prefix.ends_with('_') {
        prefix.pop();
    }
    format!("{prefix}__{hash}")
}

fn sanitize(value: &str) -> String {
    let mut output = String::with_capacity(value.len());
    let mut last_underscore = false;
    for character in value.chars() {
        let normalized = character.to_ascii_lowercase();
        let accepted = normalized.is_ascii_lowercase() || normalized.is_ascii_digit();
        if accepted {
            output.push(normalized);
            last_underscore = false;
        } else if !last_underscore {
            output.push('_');
            last_underscore = true;
        }
    }
    let trimmed = output.trim_matches('_');
    if trimmed.is_empty() {
        "tool".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// One model-visible MCP tool.
pub struct McpTool {
    connection: Arc<Connection>,
    wire: String,
    remote: String,
    description: String,
    schema: Value,
    timeout: Duration,
    result_max_bytes: usize,
    read_only: bool,
}

impl McpTool {
    /// Creates a tool from a remote declaration.
    #[must_use]
    pub(crate) fn new(
        connection: Arc<Connection>,
        remote: &RemoteTool,
        wire: String,
        timeout: Duration,
        result_max_bytes: usize,
        read_only: bool,
    ) -> Self {
        let description = remote
            .description
            .as_deref()
            .filter(|description| !description.trim().is_empty())
            .map_or_else(
                || {
                    format!(
                        "MCP tool `{}` from server `{}`.",
                        remote.name, connection.name
                    )
                },
                str::to_owned,
            );
        let schema = serde_json::to_value(remote.input_schema.as_ref())
            .unwrap_or_else(|_| json!({"type": "object"}));
        Self {
            connection,
            wire,
            remote: remote.name.to_string(),
            description,
            schema,
            timeout,
            result_max_bytes,
            read_only,
        }
    }

    /// Returns the remote tool name on the server.
    #[must_use]
    pub fn remote_name(&self) -> &str {
        &self.remote
    }

    /// Returns the server that owns this tool.
    #[must_use]
    pub fn server(&self) -> &str {
        &self.connection.name
    }

    /// Returns true when the server claimed this tool is read-only and the
    /// user opted into trusting that hint.
    #[must_use]
    pub const fn is_read_only(&self) -> bool {
        self.read_only
    }
}

#[async_trait]
impl Tool for McpTool {
    fn name(&self) -> &str {
        &self.wire
    }

    fn description(&self) -> &str {
        &self.description
    }

    fn schema(&self) -> Value {
        self.schema.clone()
    }

    fn execution_mode(&self) -> ExecutionMode {
        // MCP calls may have side effects; run them one at a time with the rest
        // of the batch to keep approvals and output ordering predictable.
        ExecutionMode::Sequential
    }

    fn prompt_snippet(&self) -> &str {
        &self.description
    }

    async fn execute(
        &self,
        call: &ToolCall,
        context: &ToolContext,
        _updates: Option<mpsc::UnboundedSender<ToolProgress>>,
    ) -> ToolResult {
        let started = Instant::now();
        let result = self
            .connection
            .call_tool(
                &self.remote,
                call.arguments.clone(),
                self.timeout,
                &context.cancel,
            )
            .await;
        let elapsed = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);

        match result {
            Ok(result) => {
                let mut mapped = map_result(
                    result,
                    &self.connection.name,
                    &self.remote,
                    self.result_max_bytes,
                );
                mapped.duration_ms = Some(elapsed);
                mapped
            }
            Err(McpError::Transport(message)) if message == "Tool call aborted" => {
                ToolResult::error("Tool call aborted")
                    .with_details(provenance(&self.connection.name, &self.remote))
            }
            Err(error) => ToolResult::error(error.to_string())
                .with_details(provenance(&self.connection.name, &self.remote))
                .with_duration(elapsed),
        }
    }
}

fn provenance(server: &str, tool: &str) -> Value {
    json!({ "mcp": { "server": server, "tool": tool } })
}

/// Maps MCP content into Codie content, truncating text to `max_bytes`.
#[must_use]
pub fn map_result(
    result: CallToolResult,
    server: &str,
    tool: &str,
    max_bytes: usize,
) -> ToolResult {
    let mut content = Vec::new();
    let mut budget = Budget {
        remaining: max_bytes,
        truncated: 0,
    };

    for block in &result.content {
        match block {
            ContentBlock::Text(text) => {
                let text = budget.take(&text.text);
                if !text.is_empty() {
                    content.push(Content::text(text));
                }
            }
            ContentBlock::Image(image) => {
                content.push(Content::Image {
                    data: image.data.clone(),
                    mime_type: image.mime_type.clone(),
                });
            }
            ContentBlock::Audio(audio) => {
                let placeholder =
                    format!("[audio: {}, {} bytes]", audio.mime_type, audio.data.len());
                content.push(Content::text(placeholder));
            }
            ContentBlock::Resource(resource) => match &resource.resource {
                ResourceContents::TextResourceContents { text, .. } => {
                    let text = budget.take(text);
                    if !text.is_empty() {
                        content.push(Content::text(text));
                    }
                }
                ResourceContents::BlobResourceContents {
                    uri,
                    mime_type,
                    blob,
                    ..
                } => {
                    content.push(Content::text(format!(
                        "[resource: {uri}, {}, {} bytes]",
                        mime_type.as_deref().unwrap_or("application/octet-stream"),
                        blob.len()
                    )));
                }
                _ => {}
            },
            ContentBlock::ResourceLink(link) => {
                content.push(Content::text(format!("{}: {}", link.name, link.uri)));
            }
            _ => {}
        }
    }

    if let Some(structured) = &result.structured_content {
        if !content.iter().any(|block| block.is_text()) {
            content.push(Content::text(truncate_json(structured, &mut budget)));
        }
    }

    if budget.truncated > 0 {
        content.push(Content::text(format!(
            "[truncated: MCP result exceeded {max_bytes} bytes, removed {} bytes]",
            budget.truncated
        )));
    }

    if content.is_empty() {
        content.push(Content::text("(empty MCP result)"));
    }

    let mut details = provenance(server, tool);
    if let Some(structured) = result.structured_content {
        details["structuredContent"] = structured;
    }

    ToolResult {
        content,
        details: Some(details),
        is_error: result.is_error.unwrap_or(false),
        terminate: false,
        duration_ms: None,
    }
}

fn truncate_json(value: &Value, budget: &mut Budget) -> String {
    let compact = serde_json::to_string(value).unwrap_or_else(|_| "null".to_owned());
    budget.take(&compact)
}

struct Budget {
    remaining: usize,
    truncated: usize,
}

impl Budget {
    fn take(&mut self, text: &str) -> String {
        if text.len() <= self.remaining {
            self.remaining -= text.len();
            return text.to_owned();
        }
        if self.remaining == 0 {
            self.truncated += text.len();
            return String::new();
        }
        let mut end = self.remaining;
        while end > 0 && !text.is_char_boundary(end) {
            end -= 1;
        }
        let kept = text[..end].to_owned();
        self.truncated += text.len() - end;
        self.remaining = 0;
        kept
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use codie_testkit::spec;
    use rmcp::model::{
        AudioContent, CallToolResult, ContentBlock, ImageContent, ResourceContents, TextContent,
    };

    fn text_result(blocks: Vec<ContentBlock>) -> CallToolResult {
        let mut result = CallToolResult::default();
        result.content = blocks;
        result
    }

    #[test]
    #[spec("MCP-004")]
    fn spec_mcp_004_maps_text_image_audio_and_resources() {
        let result = text_result(vec![
            ContentBlock::Text(TextContent::new("hello")),
            ContentBlock::Image(ImageContent::new("aGVsbG8=", "image/png")),
            ContentBlock::Audio(AudioContent::new("aGVsbG8=", "audio/wav")),
            ContentBlock::resource(ResourceContents::text("embedded", "file:///a.txt")),
            ContentBlock::resource(ResourceContents::blob("aGVsbG8=", "file:///b.bin")),
            ContentBlock::resource_link(rmcp::model::Resource::new("file:///c.txt", "c.txt")),
        ]);
        let mapped = map_result(result, "server", "tool", 4096);
        assert_eq!(mapped.content[0].as_text(), Some("hello"));
        assert!(matches!(mapped.content[1], Content::Image { .. }));
        assert!(
            mapped.content[2]
                .as_text()
                .is_some_and(|text| text.contains("audio/wav"))
        );
        assert_eq!(mapped.content[3].as_text(), Some("embedded"));
        assert!(
            mapped.content[4]
                .as_text()
                .is_some_and(|text| text.contains("resource"))
        );
        assert!(
            mapped.content[5]
                .as_text()
                .is_some_and(|text| text.contains("file:///c.txt"))
        );
        assert_eq!(mapped.details.expect("details")["mcp"]["server"], "server");
    }

    #[test]
    #[spec("MCP-004")]
    fn spec_mcp_004_preserves_errors_and_structured_content() {
        let mut result = text_result(vec![ContentBlock::Text(TextContent::new("bad"))]);
        result.is_error = Some(true);
        result.structured_content = Some(json!({"code": 7}));
        let mapped = map_result(result, "server", "tool", 4096);
        assert!(mapped.is_error);
        assert_eq!(mapped.content[0].as_text(), Some("bad"));
        assert_eq!(
            mapped.details.expect("details")["structuredContent"]["code"],
            7
        );
    }

    #[test]
    #[spec("MCP-004")]
    fn spec_mcp_004_uses_a_json_fallback_when_only_structured_content_exists() {
        let mut result = text_result(Vec::new());
        result.structured_content = Some(json!({"answer": 42}));
        let mapped = map_result(result, "server", "tool", 4096);
        assert_eq!(mapped.content[0].as_text(), Some(r#"{"answer":42}"#));
    }

    #[test]
    #[spec("MCP-006")]
    fn spec_mcp_006_truncates_text_with_a_visible_marker() {
        let result = text_result(vec![ContentBlock::Text(TextContent::new(
            "0123456789abcdef",
        ))]);
        let mapped = map_result(result, "server", "tool", 8);
        assert_eq!(mapped.content[0].as_text(), Some("01234567"));
        assert!(
            mapped.content[1]
                .as_text()
                .is_some_and(|text| text.contains("[truncated:"))
        );
    }

    #[test]
    #[spec("MCP-001")]
    fn spec_mcp_001_sanitizes_names_and_keeps_them_stable() {
        assert_eq!(
            wire_name("github", "Search-Issues"),
            "mcp__github__search_issues"
        );
        assert_eq!(wire_name("a-b", "x.y"), "mcp__a_b__x_y");
        assert_eq!(wire_name("x", "___"), "mcp__x__tool");
        let long = wire_name("server", &"a".repeat(200));
        assert_eq!(long.len(), MAX_WIRE_NAME);
        assert!(long.starts_with("mcp__server__"));
        assert_eq!(long, wire_name("server", &"a".repeat(200)));
    }
}
