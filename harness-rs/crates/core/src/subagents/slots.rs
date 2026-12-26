//! Extra host-wide budget shared across conversations and Bot roots.
//! Only running children occupy it. Lowering the budget drains existing work
//! without stopping active children or taking their borrowed slot away.
use std::sync::Mutex;
use tokio::sync::{Mutex as Queue, Notify};

#[derive(Default)]
struct Budget {
    limit: Option<usize>,
    running: usize,
}

#[derive(Default)]
pub(crate) struct SharedSlots {
    budget: Mutex<Budget>,
    // FIFO admission leaves at most one waiter on Notify. A cancelled request
    // simply releases its place; the next one rechecks capacity before waiting.
    queue: Queue<()>,
    available: Notify,
}

pub(super) struct Permit<'a>(&'a SharedSlots);

impl SharedSlots {
    pub(super) fn configure(&self, limit: Option<u8>) {
        self.budget.lock().unwrap().limit = limit.map(|n| n.max(1) as usize);
        self.available.notify_one();
    }

    pub(super) async fn acquire(&self) -> Permit<'_> {
        let _turn = self.queue.lock().await;
        loop {
            {
                let mut budget = self.budget.lock().unwrap();
                if budget.limit.is_none_or(|n| budget.running < n) {
                    budget.running += 1;
                    return Permit(self);
                }
            }
            self.available.notified().await;
        }
    }
}

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        self.0.budget.lock().unwrap().running -= 1;
        self.0.available.notify_one();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::FutureExt;

    #[tokio::test]
    async fn shrink_drains_existing_runs_and_cancellation_does_not_strand_the_queue() {
        let pool = SharedSlots::default();
        let one = pool.acquire().await;
        let two = pool.acquire().await;
        pool.configure(Some(1));
        let mut cancelled = Box::pin(pool.acquire());
        let mut next = Box::pin(pool.acquire());
        assert!(cancelled.as_mut().now_or_never().is_none());
        assert!(next.as_mut().now_or_never().is_none());
        drop(one);
        drop(cancelled);
        assert!(next.as_mut().now_or_never().is_none());
        drop(two);
        let _last = next.now_or_never().unwrap();
        assert!(pool.acquire().now_or_never().is_none());
        pool.configure(Some(2));
        let _more = pool.acquire().now_or_never().unwrap();
        assert!(pool.acquire().now_or_never().is_none());
        pool.configure(None);
        let _unlimited = pool.acquire().now_or_never().unwrap();
    }
}
