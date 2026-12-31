//! The chat loop is the sole writer of streaming events. A correction may
//! discard a proposal before its provider reports usage, even before the
//! response headers arrive. Readers return numbers only, never model output.
use super::{publish, CancellationToken, EventKind, Hub, Provider, StreamChannel};
use crate::hub::RunUsage;
use std::{future::Future, sync::Mutex, time::Duration};
use tokio::task::JoinSet;
use worldbase_protocol::types::ProviderEntry;
use worldbase_providers::{interrupted_usage, ChunkStream, TokenUsage};

const MAX_READERS: usize = 8;
const READ_TIMEOUT: Duration = Duration::from_secs(30);
const FINISH_GRACE: Duration = Duration::from_secs(2);

pub(super) struct ChatUsage<'a> {
    pub hub: &'a Hub,
    pub channel: &'a StreamChannel,
    pub stream_id: &'a str,
    pub conversation_id: &'a str,
    pub abort: &'a CancellationToken,
    pub totals: &'a Mutex<RunUsage>,
    pub entry: Option<&'a ProviderEntry>,
    pub provider: &'a dyn Provider,
    pub model: &'a str,
    pub readers: JoinSet<Option<TokenUsage>>,
}

impl ChatUsage<'_> {
    pub fn superseded(
        &mut self,
        request: impl Future<Output = anyhow::Result<ChunkStream>> + Send + 'static,
    ) {
        if !self.provider.can_drain_usage() || self.readers.len() >= MAX_READERS {
            return;
        }
        self.readers.spawn(async move {
            tokio::time::timeout(READ_TIMEOUT, interrupted_usage(request))
                .await
                .ok()
                .flatten()
        });
    }

    pub async fn record(&self, usage: &TokenUsage) {
        let event = self.totals.lock().unwrap().record(
            self.hub,
            self.conversation_id,
            self.entry,
            self.provider,
            self.model,
            usage,
        );
        publish(self.hub, self.channel, self.stream_id, event).await;
    }

    pub async fn ready(&mut self) {
        while let Some(result) = self.readers.try_join_next() {
            if let Ok(Some(usage)) = result {
                self.record(&usage).await;
            }
        }
    }

    /// Never delay a correction, tool execution or explicit cancellation.
    /// Bound the final wait across *all* readers, before the terminal frame.
    pub async fn finish(&mut self, terminal: EventKind) {
        debug_assert!(matches!(
            terminal,
            EventKind::Done { .. } | EventKind::Error { .. }
        ));
        self.ready().await;
        if !self.readers.is_empty() {
            let deadline = tokio::time::Instant::now() + FINISH_GRACE;
            while !self.readers.is_empty() {
                tokio::select! {
                    biased;
                    _ = self.abort.cancelled() => break,
                    _ = tokio::time::sleep_until(deadline) => break,
                    next = self.readers.join_next() => {
                        if let Some(Ok(Some(usage))) = next {
                            self.record(&usage).await;
                        }
                    }
                }
            }
            self.readers.abort_all();
        }
        publish(self.hub, self.channel, self.stream_id, terminal).await;
    }
}
