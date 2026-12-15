"""Moves runs from the outbox (`sync_runs`) into the queue. The only code that writes queue jobs.

Two kinds of row need a queue job:
- new runs: `status = 'queued' and enqueued_at is null` (the outbox, rule 8);
- waiting runs (rate limited, report still processing) whose last queue job has finished: they get a
  new job scheduled at `next_attempt_at`;
- lost runs: queued or running, but their job has ended (failed after its retries, finished without
  finishing the run, or deleted by the worker's cleanup). Nothing else would ever pick them up. They get a
  new job once the job has been gone a while and no live lease holds their stream, so a worker that can't
  run anything (misconfigured) retries about once a minute instead of never, and catches up when fixed.

Each row is locked with `for update skip locked`, deferred on the same connection and stamped in the
same transaction. So any number of dispatchers can run at once, and running one twice is harmless: a
row is either still unstamped (and locked by exactly one dispatcher) or stamped with a live job.
"""

from __future__ import annotations

import logging
import uuid
from dataclasses import dataclass, field

from sqlalchemy import text

from jobs.sync.engine import OutboxRow, ProcrastinateEngine

log = logging.getLogger(__name__)

_NEW = text("""
    select id, connection_id, dataset, kind from sync_runs
     where status = 'queued' and enqueued_at is null
     order by created_at
     limit :limit
     for update skip locked
""")

# A waiting run is due a new job once its previous job is no longer todo/doing (finished, failed, or
# deleted by the worker's cleanup). While that job is still running, the runner is the one that just
# set `waiting`, and its job ends right after. A run is put back only when it is nearly due: a future
# job would hold its stream's lock (Procrastinate orders a lock's jobs whether or not they are due).
_WAITING = text("""
    select r.id, r.connection_id, r.dataset, r.kind, r.next_attempt_at from sync_runs r
     where r.status = 'waiting' and r.next_attempt_at <= now() + make_interval(secs => :horizon)
       and not exists (select 1 from procrastinate_jobs j
                        where j.id = r.queue_job_id and j.status in ('todo', 'doing'))
     order by r.next_attempt_at
     limit :limit
     for update of r skip locked
""")


# A lost run: stamped at least :lost_after seconds ago, its job neither todo nor doing (or gone), and no
# live lease on its stream (a running run's own lease must lapse first, or the new job finds it busy).
# A run waiting for its next attempt is not here: _WAITING owns it.
_LOST = text("""
    select r.id, r.connection_id, r.dataset, r.kind from sync_runs r
     where r.status in ('queued', 'running') and r.enqueued_at is not null
       and r.enqueued_at <= now() - make_interval(secs => :lost_after)
       and not exists (select 1 from procrastinate_jobs j
                        where j.id = r.queue_job_id and j.status in ('todo', 'doing'))
       and not exists (select 1 from sync_streams s
                        where s.connection_id = r.connection_id and s.dataset = r.dataset
                          and s.lease_expires_at > now())
     order by r.enqueued_at
     limit :limit
     for update of r skip locked
""")


@dataclass(frozen=True)
class DispatchResult:
    new: list[uuid.UUID]
    resumed: list[uuid.UUID]
    recovered: list[uuid.UUID] = field(default_factory=list)

    @property
    def total(self) -> int:
        return len(self.new) + len(self.resumed) + len(self.recovered)


class Dispatcher:
    def __init__(self, engine: ProcrastinateEngine, *, batch: int = 100, horizon_s: float = 5.0,
                 lost_after_s: float = 60.0) -> None:
        self.engine = engine
        self.batch = batch
        self.horizon_s = horizon_s  # how early a waiting run may go back into the queue
        self.lost_after_s = lost_after_s  # how long after its last job a lost run waits to be re-queued

    def dispatch(self) -> DispatchResult:
        """One pass. Each batch is one transaction: either every row in it is queued and stamped, or
        none is (and the next pass tries again)."""
        new: list[uuid.UUID] = []
        resumed: list[uuid.UUID] = []
        with self.engine.db.begin() as conn:
            for r in conn.execute(_NEW, {"limit": self.batch}).all():
                self.engine.enqueue_locked(conn, OutboxRow(r.id, r.connection_id, r.dataset, r.kind))
                new.append(r.id)
        with self.engine.db.begin() as conn:
            for r in conn.execute(_WAITING, {"limit": self.batch, "horizon": self.horizon_s}).all():
                self.engine.enqueue_locked(conn, OutboxRow(r.id, r.connection_id, r.dataset, r.kind),
                                           run_at=r.next_attempt_at)
                resumed.append(r.id)
        recovered: list[uuid.UUID] = []
        with self.engine.db.begin() as conn:
            for r in conn.execute(_LOST, {"limit": self.batch, "lost_after": self.lost_after_s}).all():
                self.engine.enqueue_locked(conn, OutboxRow(r.id, r.connection_id, r.dataset, r.kind))
                recovered.append(r.id)
        if new or resumed:
            log.info("dispatched %d new and %d waiting run(s)", len(new), len(resumed))
        if recovered:
            log.warning("re-queued %d run(s) whose queue job ended before the run did: %s",
                        len(recovered), [str(r) for r in recovered])
        return DispatchResult(new, resumed, recovered)

    def drain(self, max_passes: int = 100) -> int:
        """Dispatch until a pass finds nothing (or `max_passes`). Returns how many runs were queued."""
        total = 0
        for _ in range(max_passes):
            result = self.dispatch()
            total += result.total
            if max(len(result.new), len(result.resumed), len(result.recovered)) < self.batch:
                break
        return total
