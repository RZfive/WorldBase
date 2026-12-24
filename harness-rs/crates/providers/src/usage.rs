//! Merge streaming usage updates without mixing native and OpenCode token bases.

use crate::TokenUsage;
use serde_json::Value;

/// OpenCode reports a second, complete breakdown in the final usage event of
/// all three APIs. Its input excludes reads and writes. Output already includes
/// reasoning. Never add these counters to the native ones or infer a missing
/// field from a counter that may use a different basis.
/// https://opencode.ai/docs/console/api/inference/#cost
fn opencode_usage(usage: &Value) -> Option<TokenUsage> {
    let tokens = &usage["opencode"]["tokens"];
    let billed = TokenUsage {
        input_tokens: tokens["input"].as_u64()?,
        output_tokens: tokens["output"].as_u64()?,
        cache_read_tokens: tokens["cache_read"].as_u64()?,
        cache_creation_tokens: tokens["cache_write_5m"]
            .as_u64()?
            .saturating_add(tokens["cache_write_1h"].as_u64()?),
        input_includes_cache_read: false,
    };
    // Some non-token billing modes supply an empty breakdown.
    (billed.total_input_tokens() > 0 || billed.output_tokens > 0).then_some(billed)
}

#[derive(Default)]
pub(crate) struct UsageAccumulator {
    native: TokenUsage,
    opencode: Option<TokenUsage>,
}

impl UsageAccumulator {
    pub(crate) fn openai() -> Self {
        Self {
            native: TokenUsage {
                input_includes_cache_read: true,
                ..Default::default()
            },
            ..Default::default()
        }
    }

    pub(crate) fn observe_openai(&mut self, usage: &Value) {
        self.opencode = opencode_usage(usage).or(self.opencode);
        let native = &mut self.native;
        native.input_tokens = usage["input_tokens"]
            .as_u64()
            .or_else(|| usage["prompt_tokens"].as_u64())
            .unwrap_or(native.input_tokens);
        native.output_tokens = usage["output_tokens"]
            .as_u64()
            .or_else(|| usage["completion_tokens"].as_u64())
            .unwrap_or(native.output_tokens);
        native.cache_read_tokens = usage["input_tokens_details"]["cached_tokens"]
            .as_u64()
            .or_else(|| usage["prompt_tokens_details"]["cached_tokens"].as_u64())
            .or_else(|| usage["prompt_cache_hit_tokens"].as_u64())
            .unwrap_or(native.cache_read_tokens);
    }

    pub(crate) fn observe_anthropic(&mut self, usage: &Value) {
        self.opencode = opencode_usage(usage).or(self.opencode);
        let native = &mut self.native;
        // Some relays provide the prompt counts only in message_delta, while
        // others send a zero delta after a populated message_start.
        for (key, count) in [
            ("input_tokens", &mut native.input_tokens),
            ("cache_read_input_tokens", &mut native.cache_read_tokens),
            (
                "cache_creation_input_tokens",
                &mut native.cache_creation_tokens,
            ),
        ] {
            if let Some(value) = usage[key].as_u64().filter(|v| *v > 0) {
                *count = value;
            }
        }
        native.output_tokens = usage["output_tokens"]
            .as_u64()
            .unwrap_or(native.output_tokens);
    }

    pub(crate) fn finish(&self) -> TokenUsage {
        self.opencode.unwrap_or(self.native)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn opencode_chat_example_counts_billed_input_and_cache_separately() {
        let mut state = UsageAccumulator::openai();
        state.observe_openai(&json!({
            "prompt_tokens": 1200, "completion_tokens": 300,
            "opencode": { "tokens": {
                "input": 1200, "output": 300, "reasoning": 120,
                "cache_read": 8000, "cache_write_5m": 0, "cache_write_1h": 0
            }}
        }));
        let usage = state.finish();
        assert!(!usage.input_includes_cache_read);
        assert_eq!(usage.total_input_tokens(), 9200);
        assert_eq!(usage.cache_read_tokens, 8000);
        assert_eq!(usage.output_tokens, 300);
    }

    #[test]
    fn partial_or_empty_billing_data_preserves_native_usage() {
        let mut state = UsageAccumulator::openai();
        state.observe_openai(&json!({
            "prompt_tokens": 9000, "prompt_tokens_details": {"cached_tokens": 8000},
            "opencode": {"tokens": {"input": 1000, "cache_read": 0}}
        }));
        state.observe_openai(&json!({
            "completion_tokens": 24,
            "opencode": {"tokens": {
                "input": 0, "output": 0, "cache_read": 0, "cache_write_5m": 0, "cache_write_1h": 0
            }}
        }));
        let usage = state.finish();
        assert!(usage.input_includes_cache_read);
        assert_eq!(usage.total_input_tokens(), 9000);
        assert_eq!(usage.cache_read_tokens, 8000);
        assert_eq!(usage.output_tokens, 24);
    }

    #[test]
    fn deepseek_hit_tokens_are_an_alias_of_included_cached_tokens() {
        let mut state = UsageAccumulator::openai();
        state.observe_openai(&json!({
            "prompt_tokens": 8192, "prompt_cache_hit_tokens": 7808, "prompt_cache_miss_tokens": 384
        }));
        assert_eq!(state.finish().cache_read_tokens, 7808);
        assert_eq!(state.finish().total_input_tokens(), 8192);
        state.observe_openai(&json!({
            "prompt_tokens_details": {"cached_tokens": 7808}, "prompt_cache_hit_tokens": 7808
        }));
        assert_eq!(state.finish().cache_read_tokens, 7808);
    }

    #[test]
    fn total_input_handles_inconsistent_and_oversize_counts() {
        let usage = TokenUsage {
            input_tokens: 1,
            cache_read_tokens: 9,
            cache_creation_tokens: 2,
            input_includes_cache_read: true,
            ..Default::default()
        };
        assert_eq!(usage.total_input_tokens(), 11);
        assert_eq!(
            TokenUsage {
                cache_read_tokens: u64::MAX,
                ..usage
            }
            .total_input_tokens(),
            u64::MAX
        );
    }
}
