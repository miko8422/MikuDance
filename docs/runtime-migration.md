# MikuBot Runtime migration

This repository now has a provider-neutral runtime foundation under
`src/runtime`. Manager CLI and Lark ingress use the Runtime API. The old
product shell remains in the source tree as a legacy surface while callers
move to the runtime boundary.

## Runtime invariants

1. A logical ManagerSession can span multiple provider processes and epochs.
2. Worker sessions are task-scoped and must be closed and archived promptly.
3. Observation never pauses a provider process.
4. Control messages are durable, idempotent and queued by default.
5. Scheduled jobs wake ManagerBot and do not spawn workers automatically.
6. Manager and worker sessions receive separate config, MCP, skills, workspace,
   memory namespace and capability sets.
7. Runtime state is written through the event store and not through Manager
   feature tables.

## Session lifecycle

```text
created → starting → idle ⇄ working ⇄ waiting_input
                         ↓
                   completed/failed
                         ↓
                 closed → archived
```

`observe` reads the current Rex terminal without changing the state. `queue`
adds a message for the next safe boundary. `steer` and `interrupt` require
provider support or an explicit caller request.

## Context and epochs

Each provider profile declares a context budget. `ContextBuilder` packs protocol,
objective, handoff, worker state, controls, memory, event deltas and recent
messages in priority order. When a profile changes, the process restarts, the
budget is full, or `/new` is requested, `EpochManager` writes a handoff packet.
The logical session ID remains stable.

## Rex boundary

`RexBackend` is a runtime interface. `RexCliClient` uses Rex's documented
`rex new`, `rex capture`, `rex send --submit`, `rex wait` and `rex api call`
commands. A server-API client can replace it without changing the supervisor.

## Staged delivery

| Stage | Result |
| --- | --- |
| 0 | Foundation contracts and final package identity |
| 1 | SQLite event/session/archive/wake store |
| 2 | Session supervisor and Rex backend |
| 3 | Codex, Claude Code and agy provider profiles |
| 4 | Fixed-budget context and epoch handoff |
| 5 | Durable time-step wake scheduler and scheduled-job boundary |
| 6 | Terminal grants and Runtime HTTP API |
| 7 | ManagerBot policy layer and isolated config/memory/capabilities |

`src/manager/cli.ts`, `src/manager/sync.ts` and `src/im/lark/runtime-adapter.ts`
are the migration seams. They call the Runtime API and contracts instead of
reaching into legacy daemon IPC. The final runtime branch does not add a
compatibility backend.

