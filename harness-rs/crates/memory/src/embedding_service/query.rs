//! Share the desktop index for a single, explicitly authorized terminal turn.
//! This cannot start a worker or hand a provider key to chat, tools or the transcript.
use super::{MemoryEmbeddingQueue, ObsoleteEmbeddingRequest};
use crate::{EmbeddingProvider, IdentityQuery, Store};
use anyhow::{ensure, Result};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Weak,
};
use worldbase_protocol::types::MemoryEmbeddingRuntimeConfig as Config;

pub enum QuerySource<'a> {
    /// Automatic recall must use the host's per-request selection.
    Prompt(Option<&'a Config>),
    /// Explicit memory_search can reuse the desktop's configured queue.
    Tool,
}

pub enum QueryVector {
    Disabled,
    IndexNotReady,
    Ready {
        generation_id: String,
        vector: Vec<f32>,
    },
}

pub(super) struct Grant {
    conversation: String,
    active: AtomicBool,
    config: Config,
    valid: Box<dyn Fn(&Store, &Config) -> bool + Send + Sync>,
}

impl Grant {
    fn allows(&self, store: &Store) -> bool {
        store.live_memory_mode(Some(&self.conversation)).can_read()
            && (self.valid)(store, &self.config)
            && self.active.load(Ordering::Acquire)
    }
}

/// Only the host holds this strong reference, even while the network is busy.
#[must_use]
pub struct QueryPermit(Arc<Grant>);

impl Drop for QueryPermit {
    fn drop(&mut self) {
        self.0.active.store(false, Ordering::Release);
    }
}

impl MemoryEmbeddingQueue {
    /// The terminal runs one chat at a time. Keep its grant separate from
    /// the document queue so an unrelated task cannot start indexing.
    pub fn allow_query_for_turn(
        &self,
        conversation: &str,
        config: Config,
        valid: impl Fn(&Store, &Config) -> bool + Send + Sync + 'static,
    ) -> Result<QueryPermit> {
        ensure!(!conversation.is_empty(), "a conversation is required");
        let mut active = self.reader.lock().unwrap();
        ensure!(
            active.upgrade().is_none(),
            "a query grant is already active"
        );
        let permit = QueryPermit(Arc::new(Grant {
            conversation: conversation.to_string(),
            active: AtomicBool::new(true),
            config,
            valid: Box::new(valid),
        }));
        *active = Arc::downgrade(&permit.0);
        Ok(permit)
    }

    /// Same identity gate, generation and revocation policy for automatic
    /// context and explicit tools. Never make a request to probe a missing index.
    pub async fn query_vector(
        &self,
        conversation: Option<&str>,
        source: QuerySource<'_>,
        text: &str,
    ) -> Result<QueryVector> {
        if text.trim().is_empty()
            || !self.store.configured_embeddings_allowed()
            || IdentityQuery::for_memory(text).local_only()
        {
            return Ok(QueryVector::Disabled);
        }
        let reader = self.reader.lock().unwrap().clone();
        let session = reader.upgrade();
        let config = if let Some(grant) = session.as_ref() {
            if Some(grant.conversation.as_str()) != conversation || !grant.allows(&self.store) {
                return Ok(QueryVector::Disabled);
            }
            if let QuerySource::Prompt(Some(expected)) = source {
                if expected != &grant.config {
                    return Ok(QueryVector::Disabled);
                }
            }
            grant.config.clone()
        } else {
            let Some(registered) = self.config.borrow().clone() else {
                return Ok(QueryVector::Disabled);
            };
            if let QuerySource::Prompt(expected) = source {
                if expected != Some(&registered) {
                    return Ok(QueryVector::Disabled);
                }
            }
            registered
        };
        let shared = session.is_some();
        drop(session);
        let Some(generation) = self
            .store
            .active_embedding_generation()?
            .filter(|g| g.matches_config(&config))
        else {
            return Ok(QueryVector::IndexNotReady);
        };
        let provider = if shared {
            self.reader_provider(&config, reader.clone(), generation.id.clone())
        } else {
            self.provider_for(&config)
        };
        let vector = match provider.embed_query(text).await {
            // Configuration changes in the HTTP adapter's pre/post guard
            // are normal revocations. No stale results or provider failures.
            Err(e) if e.is::<ObsoleteEmbeddingRequest>() => return Ok(QueryVector::IndexNotReady),
            other => other?,
        };
        let current = if shared {
            reader.upgrade().is_some_and(|g| g.allows(&self.store))
        } else {
            self.is_current_config(&config).await
        };
        if !current
            || !self.store.configured_embeddings_allowed()
            || !self.generation_current(&generation.id)
        {
            return Ok(QueryVector::IndexNotReady);
        }
        Ok(QueryVector::Ready {
            generation_id: generation.id,
            vector,
        })
    }

    fn generation_current(&self, id: &str) -> bool {
        self.store
            .active_embedding_generation()
            .ok()
            .flatten()
            .is_some_and(|g| g.id == id)
    }

    fn reader_provider(
        &self,
        config: &Config,
        reader: Weak<Grant>,
        generation: String,
    ) -> Arc<dyn EmbeddingProvider> {
        let store = Arc::clone(&self.store);
        Arc::new(
            Self::http_provider(config).with_runtime(Arc::clone(&store), move || {
                if !reader.upgrade().is_some_and(|g| g.allows(&store))
                    || !store.configured_embeddings_allowed()
                    || !store
                        .active_embedding_generation()?
                        .is_some_and(|g| g.id == generation)
                {
                    return Err(ObsoleteEmbeddingRequest.into());
                }
                Ok(())
            }),
        )
    }
}
