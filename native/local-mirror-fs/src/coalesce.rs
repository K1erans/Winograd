use std::collections::{BTreeSet, HashMap};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CoalescedBatch {
    Changes {
        watch_id: String,
        paths: Vec<String>,
    },
    Overflow {
        watch_id: String,
        reason: String,
        message: Option<String>,
    },
}

struct PendingWatch {
    paths: BTreeSet<String>,
    first_seen: Instant,
    last_seen: Instant,
    settle: Duration,
}

impl PendingWatch {
    fn deadline(&self) -> Instant {
        let settle_deadline = self.last_seen + self.settle;
        let max_deadline = self.first_seen + self.settle.saturating_mul(4);
        settle_deadline.min(max_deadline)
    }
}

pub struct EventCoalescer {
    default_settle: Duration,
    watch_settles: HashMap<String, Duration>,
    pending: HashMap<String, PendingWatch>,
}

impl EventCoalescer {
    pub fn new(default_settle: Duration) -> Self {
        Self {
            default_settle,
            watch_settles: HashMap::new(),
            pending: HashMap::new(),
        }
    }

    pub fn set_watch_settle(&mut self, watch_id: &str, settle: Duration) {
        self.watch_settles.insert(watch_id.to_string(), settle);
    }

    pub fn push_change(&mut self, watch_id: &str, rel_path: String, now: Instant) {
        let settle = self
            .watch_settles
            .get(watch_id)
            .copied()
            .unwrap_or(self.default_settle);

        let entry = self
            .pending
            .entry(watch_id.to_string())
            .or_insert_with(|| PendingWatch {
                paths: BTreeSet::new(),
                first_seen: now,
                last_seen: now,
                settle,
            });

        entry.paths.insert(rel_path);
        if now > entry.last_seen {
            entry.last_seen = now;
        }
    }

    pub fn push_overflow(
        &mut self,
        watch_id: &str,
        reason: String,
        message: Option<String>,
    ) -> CoalescedBatch {
        self.pending.remove(watch_id);
        CoalescedBatch::Overflow {
            watch_id: watch_id.to_string(),
            reason,
            message,
        }
    }

    pub fn next_deadline(&self) -> Option<Instant> {
        self.pending.values().map(PendingWatch::deadline).min()
    }

    pub fn drain_ready(&mut self, now: Instant) -> Vec<CoalescedBatch> {
        let ready_ids: Vec<String> = self
            .pending
            .iter()
            .filter_map(|(watch_id, state)| (state.deadline() <= now).then_some(watch_id.clone()))
            .collect();

        let mut batches = Vec::with_capacity(ready_ids.len());
        for watch_id in ready_ids {
            if let Some(state) = self.pending.remove(&watch_id)
                && !state.paths.is_empty()
            {
                batches.push(CoalescedBatch::Changes {
                    watch_id,
                    paths: state.paths.into_iter().collect(),
                });
            }
        }
        batches
    }

    pub fn remove_watch(&mut self, watch_id: &str) {
        self.watch_settles.remove(watch_id);
        self.pending.remove(watch_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coalesces_vscode_emacs_and_jetbrains_atomic_saves_over_50ms_window() {
        let mut coalescer = EventCoalescer::new(Duration::from_millis(50));
        let t0 = Instant::now();

        coalescer.push_change("w1", "src/app.ts".to_string(), t0);
        coalescer.push_change(
            "w1",
            "src/app.ts".to_string(),
            t0 + Duration::from_millis(12),
        );
        coalescer.push_change(
            "w1",
            "src/app.ts".to_string(),
            t0 + Duration::from_millis(25),
        );

        assert!(
            coalescer
                .drain_ready(t0 + Duration::from_millis(60))
                .is_empty()
        );

        let ready = coalescer.drain_ready(t0 + Duration::from_millis(75));
        assert_eq!(
            ready,
            vec![CoalescedBatch::Changes {
                watch_id: "w1".to_string(),
                paths: vec!["src/app.ts".to_string()],
            }]
        );
        assert!(coalescer.next_deadline().is_none());
    }

    #[test]
    fn caps_continuous_burst_so_writes_do_not_starve_forever() {
        let mut coalescer = EventCoalescer::new(Duration::from_millis(50));
        let t0 = Instant::now();

        for step in 0..8 {
            coalescer.push_change(
                "w1",
                "src/stream.log".to_string(),
                t0 + Duration::from_millis(step * 30),
            );
        }

        let ready = coalescer.drain_ready(t0 + Duration::from_millis(210));
        assert_eq!(
            ready,
            vec![CoalescedBatch::Changes {
                watch_id: "w1".to_string(),
                paths: vec!["src/stream.log".to_string()],
            }]
        );
    }

    #[test]
    fn overflow_clears_pending_changes_and_emits_immediately() {
        let mut coalescer = EventCoalescer::new(Duration::from_millis(50));
        let t0 = Instant::now();
        coalescer.push_change("w1", "src/a.ts".to_string(), t0);

        let batch = coalescer.push_overflow(
            "w1",
            "watcher_overflow".to_string(),
            Some("IN_Q_OVERFLOW".to_string()),
        );
        assert_eq!(
            batch,
            CoalescedBatch::Overflow {
                watch_id: "w1".to_string(),
                reason: "watcher_overflow".to_string(),
                message: Some("IN_Q_OVERFLOW".to_string()),
            }
        );
        assert!(
            coalescer
                .drain_ready(t0 + Duration::from_secs(1))
                .is_empty()
        );
    }
}
