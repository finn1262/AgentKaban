---
title: OpenKaban — Implementation Plan
status: draft-v1
date: 2026-11-30
type: plan
tags: [opencode, plugin, kanban, agents]
---

# OpenKaban — Implementation Plan

This plan implements `openkaban-spec.md`. It is ordered so the riskiest unknowns (experimental GUI API, spawning sessions from a plugin) are proven first, the file format and state machine are locked before anything depends on them, and the user-visible board arrives only once the engine underneath is trustworthy. Effort sizes are relative: S is roughly a day or less, M a few days, L about a week.

## Repository layout

```
openkaban/
  package.json            exports: "." (server), "./gui-experimental" (built CJS)
  vite.config.ts          gui() preset from @opencode/plugin/gui/vite
  src/
    core/                 schema, parser, store, state machine, locks, ids, index
    server/               plugin entry, tools, dispatcher, guardrails, rpc contract
    gui/
      host/               ALL @opencode/plugin/gui calls live here (adapter)
      board/              Solid components: columns, cards, review card, dropdown
      definition.ts       stores, icons, i18n
    rpc.ts                RPC contract shared by server and GUI (types only to GUI)
  test/                   unit, property, integration
  docs/                   spec, plan, user guide
```

Tooling: TypeScript, Bun, Vitest (with fast-check for property tests), Vite plus the OpenCode GUI preset, Solid. The `@opencode/plugin` version is pinned to a tested range.

## Phase 0 — Spikes (M)

Goal: replace every "to verify" item in the spec with a fact before building on it.

1. Minimal plugin with a server part, a GUI panel and one RPC call, loaded from a local directory with `vite build --watch`.
2. From the server part: create a child session in a given directory with a chosen agent, send a prompt, observe `session.idle` and error events.
3. Register a custom tool and confirm the calling session ID is available (needed to enforce "workers only touch their own task").
4. Confirm whether a panel can be opened with no active session, and read the project list from the sidecar server data.
5. Prove an `Ipc` push event from `main` to a window; test `fs.watch` on a Windows path with Obsidian-style editing.
6. Check whether usage or cost data is available to the server part for budgets.

Exit criteria: a short findings note appended to the spec; any failed assumption has a documented fallback (for example polling instead of push, or approximate budgets).

## Phase 1 — Core library (L)

Goal: a correct, boring, heavily tested file store with no OpenCode dependency.

- Zod/Effect schema for frontmatter and `config.yml`; parser and serializer that preserve body text and tolerate CRLF and unknown keys.
- State machine with the transition table and dependency cycle detection.
- Store: per-project write queue, atomic write with Windows retry, revision checks, ID reservation, external-edit adoption, quarantine to `_invalid/`.
- Activity log append, derived index cache that rebuilds from files.
- Scaffolding function that creates `.openkaban/` and its `.gitignore`.

Acceptance: 100% of illegal transitions rejected; property tests show no lost updates under concurrent writers; a corrupted file never gets overwritten; index rebuild equals incremental state.

## Phase 2 — Server plugin and agent tools (M)

Goal: agents can read and manage the board through tools, with no GUI and no automation yet.

- Plugin entry, tool registration, role enforcement (planner vs worker) using the session ID.
- Guardrails module: depth, creation rate, attempt cap, locked priority.
- RPC contract for the GUI: list boards, get board, create, update, move, answer review, pause/resume.
- Event hook that logs session activity against leases.

Acceptance: in a real OpenCode session an agent can create, update and complete tasks; a worker session cannot modify another task; guardrails trip with clear tool errors.

## Phase 3 — Dispatcher and planner (L)

Goal: tasks flow from Inbox to Done without the user.

- Eligibility function (deps, leases, caps, `touches` overlap) as a pure, tested module.
- Claim, spawn child session, brief builder, contract enforcement, nudge-then-escalate.
- Lease heartbeats, backoff retries, startup recovery of expired leases.
- Planner session: board snapshot, rubric from config, triage of Inbox goals into tasks.
- Needs Review resume: answers and timeout defaults re-queue the task with the answer injected into the brief.

Acceptance: an end-to-end test (scripted fake agents first, then real agents) where a goal is decomposed, two non-overlapping tasks run in parallel, a dependent task waits, one task asks a question, the answer resumes it, and killing the server mid-run recovers on restart with no duplicate work.

## Phase 4 — GUI board (L)

Goal: the board the user actually sees.

1. Host adapter and read-only panel: columns, cards, project dropdown, enable-for-project action.
2. Interactions: quick-add, drag-and-drop on legal transitions, priority and label edit, card detail with body preview.
3. Needs Review card: options, default, free text, sign-off approve/request-changes.
4. Titlebar pill with badge and busy state, command palette entries, composer pill for running sessions.
5. Freshness: `Ipc` watcher events with polling fallback.
6. Mobile/narrow view, keyboard navigation, i18n keys for all strings.

Acceptance: a user can run an entire goal-to-done flow from the GUI; switching the dropdown between two projects shows each project's own board; the pill count matches Needs Review.

## Phase 5 — Autonomy, notifications and hardening (M)

- Autonomy presets and the settings page; proceed-after-timeout logic; permission-request mapping from `permission.asked`.
- Budget caps (real if Phase 0 found usage data, otherwise task-count and time proxies).
- `ctx.attention.notify` for new Needs Review items with de-duplicating IDs across windows.
- Kill switch ("Pause all") in pill and panel.
- Optional per-task git worktree isolation behind a flag.
- Prompt-injection hygiene in brief building; path confinement tests.

Acceptance: Strict, Balanced and Autonomous each behave per the spec table in an integration test; a runaway-planner test hits the rate limit and raises a failure card instead of looping.

## Phase 6 — Packaging and release (S–M)

- Build the GUI CJS bundle and verify it loads from the packed npm tarball, not just the local directory.
- Document install (`opencode.jsonc` plugin entry — the desktop app reads only `opencode.json(c)`), configuration and the Windows notes.
- CI matrix against the latest and previous OpenCode versions with a GUI smoke test.
- File the upstream request for an Automations navigation slot and link it from the README.
- Dogfood on one real project for a week before a public release.

## Testing strategy

Unit and property tests for `core` carry most of the weight because corruption there destroys user data. Dispatcher logic is split into pure functions (eligibility, ordering, backoff) and a thin effectful shell, tested with a fake session driver. Integration tests run the real server part against a scripted fake agent, then a small set of tests against a real OpenCode instance. GUI tests cover the adapter contract and the review-card state logic; visual checks are manual per release because the SDK is experimental.

## Risks and mitigations

| Risk | Likelihood | Mitigation |
|---|---|---|
| GUI SDK changes between releases | High | Adapter folder, pinned versions, CI against two versions. |
| Plugin cannot spawn or prompt child sessions as assumed | Medium | Phase 0 spike first; fall back to advisory delegation via the primary agent's own task tool. |
| No push channel for live updates | Medium | Polling revision endpoint. |
| Runaway cost from autonomous agents | Medium | Always-on guardrails, kill switch, conservative Balanced default. |
| Windows file-locking quirks | Medium | Retry/backoff writes, tests on a Windows CI runner. |
| Parallel agents conflict on files | High | `touches` overlap rule now, worktree isolation later. |

## Definition of done for v1

A user can enable OpenKaban on a project, type a goal into Inbox, watch the planner break it into prioritized tasks, see sub-agents complete independent tasks in parallel, answer one batched question in Needs Review, and find the finished work in Done, all with the files readable and editable as plain Markdown, and with the board recovering cleanly after Desktop is closed and reopened.
