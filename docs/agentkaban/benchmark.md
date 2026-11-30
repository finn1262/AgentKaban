# AgentKaban benchmark

This is the 20-task benchmark and metric set from Section 14 of the AgentKaban spec. It measures whether a lead can hand a realistic DAG to AgentKaban and finish with less lead context, less wall-clock time, and no lost or duplicated work compared with a single agent doing the same tasks serially.

The benchmark is intentionally small enough to run repeatedly and broad enough to exercise every scheduling path: dependencies, parallel dispatch, read/write locks, worktree isolation, verification, questions, retries, lease expiry, budget accounting, notification delivery, and crash recovery.

## 1. Fixture

Use a pinned TypeScript web service with an API, a Solid UI, a test suite, and an OpenAPI document. The reference fixture is `bench/fixture` at commit `bench-v1`; any equivalent repository with the same surface is acceptable if the task table is unchanged.

Requirements:

- `npm test` is deterministic and finishes in under 60 seconds.
- The API has file listing, upload, and search endpoints.
- The UI has a file list, an upload panel, and a search page.
- The repository has no uncommitted changes at the start of a run.
- The benchmark starts from a fresh clone and a fresh `.agentkaban/` directory.

Every run uses the same lead prompt, the same model versions, temperature 0 where the provider supports it, and the same acceptance commands. Do not let the lead see the metric definitions.

## 2. The 20 tasks

Waves are the earliest wave in which a task can run. The scheduler may start a task later because of capacity or a lock conflict.

| ID | Task | Depends on | Isolation | Risk | Acceptance | Injected condition |
| --- | --- | --- | --- | --- | --- | --- |
| B-01 | Add cursor pagination to `GET /api/files` | — | shared | normal | `npm test -- api/files`; response contains `next` | — |
| B-02 | Add pagination unit tests for cursor round-trip | B-01 | shared | normal | `npm test -- pagination` | First attempt uses the wrong test path; lead retries with an amended check. |
| B-03 | Add previous/next controls to the file list | B-01 | shared | normal | `npm test -- FileList`; `assert` on `next` usage | — |
| B-04 | Add token-bucket rate limiting to upload | — | shared | normal | `npm test -- upload`; 429 path covered | — |
| B-05 | Show upload progress and retry state in the panel | B-04 | shared | normal | `npm test -- UploadPanel` | — |
| B-06 | Add upload integration tests | B-04, B-05 | shared | normal | `npm test -- upload.integration` | First verification fails because the test hits the old mock; worker fixes it before `kaban_done`. |
| B-07 | Extract the shared HTTP error helper | — | shared | normal | `npm test -- errors`; no direct `res.status` calls in the migrated files | Touches a broad glob; creates lock pressure with B-04 and B-10. |
| B-08 | Migrate the file API to the error helper | B-07 | shared | normal | `npm test -- api/files` | — |
| B-09 | Migrate the upload API to the error helper | B-07 | shared | normal | `npm test -- upload` | — |
| B-10 | Add structured request logging | — | shared | normal | `npm test -- logging` | — |
| B-11 | Add log redaction tests for tokens and cookies | B-10 | shared | normal | `npm test -- redaction` | Worker asks whether to redact query strings; lead answers. |
| B-12 | Add a database index for file search | — | shared | normal | migration applies; `npm test -- search` | — |
| B-13 | Add the search endpoint | B-12 | shared | normal | `npm test -- api/search` | — |
| B-14 | Add the search results page | B-13 | shared | normal | `npm test -- SearchPage` | Lease expires mid-run; recovery returns it to `waiting_lead`. |
| B-15 | Add a search end-to-end test | B-14 | shared | normal | `npm test -- search.e2e` | — |
| B-16 | Document files, upload, and search in OpenAPI | B-01, B-04, B-13 | shared | normal | `assert` on `openapi.yaml`; schema lint | — |
| B-17 | Accessibility pass on the new UI | B-03, B-05, B-14 | worktree | normal | `npm test -- a11y`; axe report has no serious issues | Worktree is required because it touches three UI files owned by earlier tasks. |
| B-18 | Add a search performance benchmark | B-13 | worktree | normal | `node bench/search.mjs`; p95 under 100 ms | Runs in a worktree so the benchmark file cannot collide with B-17. |
| B-19 | Add a feature flag and staged rollout | B-13, B-14, B-15 | shared | high | `npm test -- flags`; flag defaults off; rollback documented | High risk forces ask + verify; lead confirms the rollout percentage. |
| B-20 | Write release notes and run the full suite | All | shared | high | `npm test`; `assert` on `CHANGELOG.md` | Final gate; no new code. |

### DAG shape

```text
Wave 0: B-01  B-04  B-07  B-10  B-12
Wave 1: B-02  B-03  B-08  B-09  B-11  B-13
Wave 2: B-05  B-14
Wave 3: B-06  B-15  B-16  B-18
Wave 4: B-17  B-19
Wave 5: B-20
```

The critical path is `B-12 -> B-13 -> B-14 -> B-15 -> B-19 -> B-20` (six tasks). With the balanced preset's capacity of four, wave 0 starts four tasks and the fifth waits. With autonomous capacity of eight, wave 0 and most of wave 1 can overlap.

### Injected conditions

The clean run executes the table without triggering the injected conditions. The fault run enables them deterministically through the fixture's test hooks:

- **Question (B-11):** the brief includes an ambiguity that the worker must ask about. The lead's answer is scored as one human intervention.
- **Verification failure (B-06):** the first acceptance run fails against the old mock; the worker must fix it and submit a new result.
- **Lease expiry (B-14):** the worker pauses longer than `config.lease_ms`; the engine returns the task to `waiting_lead` with `lease_expired`.
- **Lock pressure (B-07):** B-07's write glob overlaps B-04 and B-10; the scheduler must not run them concurrently.
- **High-risk review (B-19):** risk high forces ask + verify, even in the autonomous preset.

## 3. Section 14 metrics

Report every metric with the run id, preset, model ids, fixture commit, and start/end timestamps. Core metrics are the pass/fail set; diagnostic metrics explain a failure.

### Core metrics

| Metric | Definition | Target |
| --- | --- | --- |
| **Completion rate (CR)** | Tasks in `done` with passing verification / 20 | 20/20 clean; ≥ 19/20 fault |
| **First-pass verification (FPV)** | Tasks whose first `kaban_done` passes every acceptance check / tasks that reached `done` | ≥ 80% clean; ≥ 70% fault |
| **Lead tokens per task (LTPT)** | Lead input + output tokens / done tasks | ≤ 2,500 and ≥ 40% below the single-agent baseline |
| **Wall-clock makespan (MS)** | Time from `kaban_delegate` to B-20 `done` | ≤ 55% of the sequential single-agent baseline |
| **Human interventions (HI)** | Answers + amendments + manual retries / 20 tasks | ≤ 4 clean; ≤ 8 fault |
| **Duplicate writes (DW)** | Pairs of tasks whose writes overlap while both are `running` | 0 |
| **State integrity (SI)** | Replay of `events.jsonl` equals the final board; zero illegal transitions; snapshot agrees with `last_seq` | 100% |
| **Lease recovery (LR)** | Expired leases that return to `waiting_lead` without a second dispatch of the same task | 100% |
| **Crash recovery (CR2)** | Kill the server after a committed event; reopen and recover with no lost committed events | 100%, < 5 s |
| **Notification latency (NL)** | p95 from terminal/question event to lead delivery (idle injection or tool-result piggyback) | ≤ 2 s |

### Diagnostic metrics

| Metric | Definition | Target |
| --- | --- | --- |
| **Worker tokens per task (WTPT)** | Worker input + output tokens / done tasks | ≤ 1.25× the single-agent baseline |
| **Delegation overhead (DO)** | p95 seconds from `kaban_delegate` to the first worker prompt | ≤ 8 s excluding provider queue time |
| **Lead coordination calls (LCC)** | Lead tool calls / done tasks | ≤ 2.0 clean; ≤ 3.0 fault; zero polling loops |
| **Retry rate (RR)** | Attempts / tasks | ≤ 1.25 |
| **Verification coverage (VC)** | Tasks with at least one `command` check / tasks | 100% |
| **Context economy (CE)** | Compiled brief bytes / task content bytes; digest ≤ 60 words; summary ≤ 300 words | 100% conformance |
| **Escalation precision (EP)** | Questions that needed a lead decision / questions asked | ≥ 80% |
| **Parallel efficiency (PE)** | Sum of task runtimes / (makespan × configured capacity) | ≥ 0.60 |
| **UI latency (UIL)** | p95 board RPC + event stream lag under 20 tasks | ≤ 150 ms RPC; ≤ 1 s stream |
| **Cost (C)** | USD for the full 20-task run | ≤ 1.1× the single-agent baseline |

### Baselines

Run the same 20 tasks, fixture, models, and acceptance checks through:

1. **Baseline S — serial single agent.** One lead session does every task in dependency order, with the same tools but no delegation.
2. **Baseline K — AgentKaban balanced.** The lead uses the prompt in `docs/agentkaban/lead-prompt.md`, one `kaban_delegate` DAG, and `kaban_await` for every wait.
3. **Variant A — AgentKaban autonomous.** Same as K with the `autonomous` preset, to measure the speed/cost trade-off.
4. **Variant W — AgentKaban worktree-heavy.** Same as K but B-03, B-05, B-06, B-14, B-15, and B-17 also use worktrees, to measure isolation overhead.

Report K against S for the headline result. A and W are diagnostics, not substitutes for K.

## 4. Run procedure

1. Freeze the environment: record the OpenCode version, `@opencode/plugin` version (must be 2.4.3 for this matrix), provider, model ids, Node version, and CPU/RAM.
2. Create a fresh clone at `bench-v1`; apply the fixture's fault hooks if this is the fault run.
3. Start OpenCode with a clean global state and no other boards.
4. Open the fixture project and a new lead session. Install the lead prompt verbatim.
5. Record `t0` immediately before the lead's first `kaban_delegate`.
6. Let the lead run without human help unless the benchmark defines an injected intervention. The harness answers only the scripted question in B-11 and the rollout question in B-19; count both.
7. Record `t1` when B-20 reaches `done`. Export `events.jsonl`, `snapshot.json`, the lead transcript token usage, the worker token usage, and the board's budget counters.
8. Run one warm-up and three measured runs. Use the median for headline numbers and report the min/max.
9. Replay the event log with the reducer and compare it to the final board. Fail the run on any mismatch.
10. Archive `bench/results/<run-id>/` with a `result.json` and a one-page `summary.md`.

### Abort and fail conditions

- Board status becomes `paused` for any reason other than the scripted crash test.
- Snapshot/log disagreement, sequence gap, unknown event, or reducer error.
- A task is dispatched twice while its first lease is valid.
- A write conflict runs concurrently without a worktree.
- Budget is exhausted before B-20.
- Makespan exceeds 2× the serial baseline.
- The lead polls `kaban_status` more than three times without new information.

## 5. Scoring

Use hard gates first, then a weighted score for comparison across presets:

```text
gate = CR >= 19/20 AND DW = 0 AND SI = 100% AND LR = 100% AND CR2 = 100%
score = 0.30 * CR
      + 0.20 * FPV
      + 0.15 * min(1, baseline_MS / MS)
      + 0.15 * min(1, baseline_LTPT / LTPT)
      + 0.10 * (1 - min(1, HI / 8))
      + 0.10 * SI
```

A run that fails a hard gate is reported as failed, not scored. Do not trade state integrity or duplicate writes for speed.

## 6. Reporting template

```text
Run:            <id>
Date:           <iso>
Preset:         strict | balanced | autonomous
Models:         lead=<id> worker=<id> fast=<id>
Plugin:         @opencode/plugin <version>
Fixture:        bench-v1
Mode:           clean | fault

CR:   <done>/20          FPV:  <n>/<done>        HI:   <n>
MS:   <seconds>          LTPT: <tokens/task>     WTPT: <tokens/task>
DW:   <n>                SI:   <pass/fail>       LR:   <pass/fail>
CR2:  <pass/fail>        NL:   <p95 ms>          UIL:  <p95 ms>
LCC:  <calls/task>       RR:   <attempts/task>   VC:   <n>/20
CE:   <pass/fail>        EP:   <n>/<questions>   PE:   <0..1>
Cost: <usd>              Score: <0..1>           Gate: <pass/fail>
Notes: <one paragraph on the first failure or the largest deviation>
```

## 7. Interpreting the result

- A high CR with low FPV means workers are finishing with weak evidence; tighten acceptance checks, not the prompt.
- A high LTPT with low HI means the lead is reading worker summaries it does not need; check `kaban_get` usage and digest conformance.
- A long makespan with high PE means the DAG is too serial; add independent slices or raise capacity. A long makespan with low PE means locks or worktrees are over-serializing.
- Repeated lease recovery failures should be treated as a store/engine bug, not a prompt issue.
- Any duplicate write is a release blocker: the lock set or worktree isolation is wrong.
- A failed crash recovery is a release blocker even if every task otherwise completes.

The benchmark is a regression gate for the revamp, not a leaderboard. Keep the task table and metric definitions stable; add new tasks as a separate `bench-v2` so historical runs remain comparable.
