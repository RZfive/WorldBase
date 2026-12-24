//! Opt-in per-call observations for the harness evaluation. No request data,
//! secrets, headers, URLs, error strings or response contents are exposed.
//! Scope to a provider future, not the process: simultaneous trials and
//! background calls must never be attributed to each other.
use std::{future::Future, sync::Arc, time::Instant};

#[derive(Debug, Clone, Copy)]
pub enum Event {
    Attempt {
        started: Instant,
        status: Option<u16>,
        outcome: &'static str,
    },
    FirstByte,
}

type Observer = Arc<dyn Fn(Event) + Send + Sync>;
tokio::task_local! {
    static OBSERVER: Observer;
}

pub async fn observe<F: Future>(
    f: F,
    on_event: impl Fn(Event) + Send + Sync + 'static,
) -> F::Output {
    OBSERVER.scope(Arc::new(on_event), f).await
}

pub(crate) fn record(
    started: Instant,
    result: &Result<reqwest::Result<reqwest::Response>, tokio::time::error::Elapsed>,
) {
    let _ = OBSERVER.try_with(|observer| {
        let (status, outcome) = match result {
            Ok(Ok(response)) => (Some(response.status().as_u16()), "headers"),
            Err(_) => (None, "header_timeout"),
            Ok(Err(e)) if e.is_connect() => (None, "connect_error"),
            Ok(Err(e)) if e.is_timeout() => (None, "timeout"),
            Ok(Err(_)) => (None, "transport_error"),
        };
        observer(Event::Attempt {
            started,
            status,
            outcome,
        });
    });
}

// The caller polls the byte stream after the scoped send future has returned.
pub(crate) fn first_byte() -> impl FnMut(&reqwest::Result<bytes::Bytes>) {
    let mut observer = OBSERVER.try_with(Arc::clone).ok();
    move |item| {
        if item.as_ref().is_ok_and(|chunk| !chunk.is_empty()) {
            if let Some(callback) = observer.take() {
                callback(Event::FirstByte);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn first_byte_is_per_request_and_ignores_empty_chunks() {
        let calls = Arc::new(AtomicUsize::new(0));
        let sink = calls.clone();
        let mut tapped = observe(async { first_byte() }, move |_| {
            sink.fetch_add(1, Ordering::Relaxed);
        })
        .await;
        tapped(&Ok(bytes::Bytes::new()));
        first_byte()(&Ok(bytes::Bytes::from_static(b"x")));
        assert_eq!(calls.load(Ordering::Relaxed), 0);
        tapped(&Ok(bytes::Bytes::from_static(b"a")));
        tapped(&Ok(bytes::Bytes::from_static(b"b")));
        assert_eq!(calls.load(Ordering::Relaxed), 1);
    }
}
