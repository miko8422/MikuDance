# MikuBot Runtime

MikuBot Runtime is a local agent runtime and ManagerBot harness for Codex, Claude Code, and agy sessions. It provides session supervision, non-pausing observation, queued control injection, durable wake scheduling, bounded context epochs, archive search, and a terminal access gateway.

The default ManagerBot provider is Codex. ManagerBot runs with a dedicated configuration, skills, MCP catalog, workspace and memory namespace. Worker sessions receive only the capabilities explicitly granted to their task.

## Runtime architecture

```text
Lark | Telegram | Fish intent | CLI | HTTP
                    |
              ManagerBot App
                    |
  Session Supervisor · Event Store · Control Queue
  Wake Scheduler · Context/Epoch · Archive · Dashboard API
                    |
           Rex Terminal Backend
                    |
        Codex · Claude Code · agy
```

The foundation does not depend on a particular chat provider or product workflow. Lark, news, feeds, workspace aliases, scheduled reports and Manager commands are application plugins above the runtime contracts.

## Current foundation modules

| Module | Responsibility |
| --- | --- |
| `src/runtime/contracts.ts` | Session, event, control, wake, context and archive contracts |
| `src/runtime/event-store.ts` | Durable SQLite event, session, handoff, archive and wake store |
| `src/runtime/session-supervisor.ts` | Session lifecycle, observation, control delivery and closure |
| `src/runtime/control-queue.ts` | Idempotent queue, steer, interrupt and close requests |
| `src/runtime/context.ts` | Fixed-budget context packing and epoch handoff packets |
| `src/runtime/wake-scheduler.ts` | Event-driven and time-step ManagerBot wake requests |
| `src/runtime/providers.ts` | Codex, Claude Code and agy provider profiles |
| `src/runtime/rex-backend.ts` | Rex Terminal backend boundary |
| `src/runtime/terminal-gateway.ts` | User and ManagerBot terminal grants |
| `src/runtime/runtime-api.ts` | Local Runtime HTTP API |
| `src/runtime/manager-runtime.ts` | ManagerBot application policy layer |

## ManagerBot behavior

ManagerBot is a logical long-lived session. Its model process may sleep, restart, compact context or switch provider without changing the logical session ID.

Worker sessions are task-scoped. On completion or termination they are closed, their final result is archived, and their terminal resources are released.

Scheduled jobs wake ManagerBot directly. They do not create worker sessions. Heavy work is dispatched only after a user request or an explicit ManagerBot plan.

## Runtime commands

```bash
npm install
npm run runtime:check
npm run runtime:test
npx tsc

# after building
node dist/runtime-cli.js health
node dist/runtime-cli.js providers
node dist/runtime-cli.js sessions
node dist/runtime-cli.js archives

# runtime HTTP API
npm run runtime:build
npm run runtime:serve
```

Set `MIKUBOT_RUNTIME_DATA` to choose the runtime SQLite location. The default is `~/.mikubot/runtime/runtime.sqlite`.

## Runtime API

The HTTP API is exposed by `RuntimeApi` and is intended for ManagerBot, Dashboard and Web Terminal clients.

```text
GET  /api/runtime/health
GET  /api/runtime/sessions
GET  /api/runtime/sessions/:id
GET  /api/runtime/sessions/:id/events?after=N
GET  /api/runtime/sessions/:id/archive
POST /api/runtime/sessions/:id/observe
POST /api/runtime/sessions/:id/controls
POST /api/runtime/sessions/:id/close
GET  /api/runtime/archives
POST /api/runtime/manager/input
POST /api/runtime/manager/profile
```

Mutating requests can use `Authorization: Bearer <runtime-token>`.

## Repository boundaries

`src/runtime` is the foundation. Existing Lark, ManagerBot and content features remain application modules while they are migrated to the runtime interfaces. Provider-specific process details belong in `src/runtime/providers` or an adapter plugin. No application feature should reach into the SQLite tables directly.

## Verification

The foundation acceptance suite covers Rex-backed session creation, observation, control delivery and archive, idempotent non-pausing control queue behavior, bounded context packing, ManagerBot wake handling, the scheduled-job worker boundary, provider profile switching across an epoch handoff, Codex/Claude/agy registration, and terminal grant read/write/revoke behavior.

```bash
npm run runtime:test
npm run runtime:check
```
