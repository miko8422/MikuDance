# MikuDance plan v0 (superseded) — Long-Lived Manager Bot Based on botmux

> Version: 1.0 · Date: 2026-09-30  
> Purpose: A directly implementable specification for Codex covering goals, architecture, behavioral contracts, and acceptance criteria.  
> Primary repository: `https://github.com/deepcoldy/botmux`  
> Memory backend: `https://github.com/Gentleman-Programming/engram`  
> User model: single user, personal use. Complete the full framework and a runnable end-to-end loop first, then optimize the interaction experience.

## 0. Primary Instructions for the Implementing Codex

Implement this document on top of the existing botmux project. Do not redesign it into an autonomous multi-agent commander that decomposes tasks on its own, and do not deliver only design documentation or a static page.

Before making changes, read the development instructions, runtime procedures, and testing conventions of the current checkout, and inventory the actual local versions and capabilities of botmux, Codex, and Engram. Preserve the user's existing configuration and running sessions. Work on a local development branch by default; do not automatically commit upstream, push to a remote, or expose any public service.

The product requirements below are already decided and must not be asked again. For ordinary engineering details that are not explicitly specified, use the defaults in this document or implementations consistent with the repository, and record those choices in the implementation notes. User intervention is required only for missing credentials, genuinely incompatible interfaces, or irreversible operations. Missing online credentials are not a reason to skip local implementation or contract testing, but mock tests must never be represented as successful real integration.

**The final delivery must include: a runnable Manager, an isolated Codex runtime, Engram integration, execution-session management adapters, history collection and retrieval, a project monitor/dashboard, retention/decay, recovery, and tests.** Implementation may proceed by milestones, but all of these modules are in scope for this delivery.

### 0.1 Latest Decisions Override Earlier Discussion

- Do not impose a restriction that only one write session may exist for the same working directory; only inspect, inventory, and warn.
- The user does not need to operate botmux sessions one by one; the natural-language management entry point is always `manager_bot`.
- The Manager itself is a native Codex chat and can handle queries, Skill calls, and other small tasks.
- One independent engineering requirement maps to one current primary execution chat; the Manager does not autonomously split it into multiple engineering sessions.
- Use Engram for long-term memory; do not build another memory database or vector retrieval engine.
- Manager runtime metadata, checkpoints, and raw history are stored independently and must not all be packed into Engram.
- Native Manager chats are not written into the primary botmux engineering-session table and must not appear on the engineering dashboard as if they were engineering requirements.
- **The retention window starts when the most recent valid Manager request completes, not when the Manager chat was created.**
- **After completion, retain the chat for a fixed 2 hours, then apply the user-provided logarithmic decay function; do not force a switch exactly at the two-hour mark.**
- By default, automatic decay-based closure applies only to Manager chats and does not change the existing lifecycle of engineering execution sessions.
- All architecture diagrams must remain as Mermaid source; do not replace them with generated images.

## 1. Product Goals and Non-Goals

### 1.1 Goals

The user should only need to talk to a single `manager_bot` in Feishu to discuss requirements, handle lightweight requests, find past tasks, choose whether to reuse an old session or create a new one, add execution instructions, receive results, and explicitly obtain a direct-operation link for a particular execution session.

The user should experience one continuous long-lived assistant. The underlying Manager chat may be safely reclaimed, after which a new chat can be started from a checkpoint plus selective memory to continue the topic. Execution sessions remain managed by botmux; the Manager does not take over their internal coding loops.

Provide a Monitor grouped by project and actual working directory. The dashboard is an auxiliary surface for observation and explicit direct access, not a task console the user must operate.

### 1.2 Non-Goals

- Do not build a multi-tenant platform, team permission system, or complex task DAG.
- Do not let the Manager autonomously decompose tasks, automatically start multiple reviewers/coders, or append unlimited optimization rounds.
- Do not require git worktrees and do not add cross-requirement write locks on working directories.
- Do not require the user to specify a UUID, botmux topic, or terminal window in every conversation.
- Do not automatically promote all conversation content into long-term memory.
- Do not implement a new Codex model or execution engine, and do not fork Codex; reuse native chat capabilities.
- Do not enable Engram Cloud, cross-device synchronization, automatic upload, or a second long-term memory system.
- Do not claim that longer chat retention reduces model token cost; this must be measured empirically.

## 2. Definitions, Identity, and Sources of Truth

### 2.1 Object Definitions

| Object | Meaning |
|---|---|
| `manager_id` | Stable logical Manager identity bound to the Feishu user/chat |
| `manager_epoch_id` | Lifecycle of one native Manager chat, e.g. M1, M2 |
| `manager_codex_thread_id` | Current native Codex thread ID for the Manager |
| `request_id` | One durably accepted user request or semantic event that is allowed to wake the Manager |
| `project_id` | A project as understood by the user; may be associated with multiple working directories |
| `workspace_id` | Host/environment identity plus the normalized actual working directory |
| `task_id` | One engineering requirement the user explicitly wants to advance independently, not every small query |
| `botmux_session_id` | Engineering execution-session ID managed by botmux |
| `execution_codex_thread_id` | Native Codex thread corresponding to an engineering execution session; persist when obtainable |
| `trigger_id` / `native_turn_id` | Precise link to a specific delivery and model turn; not the same as a session ID |
| `engram_session_id` | Engram memory-session identifier; do not assume it equals any ID above |

"One requirement, one session" means one current primary engineering chat. After the user explicitly reopens/restarts it, preserve the historical relationship to the old chat, but only the new chat becomes the current target for that requirement. Sub-agents remain internal to the engineering Codex and do not automatically become new tasks or independently managed objects.

### 2.2 Data Authority

| Data | Authoritative Source | How the Manager Uses It |
|---|---|---|
| Engineering-session runtime, closure, delivery status, and operation capabilities | botmux | Read and operate through adapters; never directly modify its database |
| Current native Manager chat and retention state | Manager Runtime Controller + runtime DB | Maintained independently and isolated from engineering sessions |
| Project ownership, task bindings, archive labels, conversation focus | Manager DB | Persisted facts |
| Curated task summaries, durable preferences, project knowledge | Engram | Read/write through MCP on demand |
| Messages, tool results, obtainable execution events | Archive Store | Append-only archival and scoped retrieval |
| Monitor display state | Projection of the sources above | Not an independent source of truth |

The Manager DB may cache botmux state, but every cache entry must include `observed_at`, source, and a synchronization watermark. When disconnected, display stale/unknown; old memory must never determine real-time state.

## 3. Overall Architecture

```mermaid
flowchart TB
    U["User: talks only to manager_bot in Feishu"]
    G["Feishu Gateway: authentication, deduplication, message routing"]
    U --> G
    G --> U

    subgraph MD["Independent Manager Domain"]
        R["Runtime Controller: stable identity, event queue, retention, safe shutdown"]
        M["Current native Codex chat M_n: conversation, small tasks, retrieval, forwarding"]
        D[("Manager DB: epoch, checkpoint, project ownership, pending work, operation ledger")]
        B["Bootstrap and Manager-specific Hooks"]
        R --> M
        M --> R
        R <--> D
        D --> B
        B --> M
    end

    G --> R
    R --> G

    subgraph MEM["Independent Memory and History Domain"]
        MP["Engram MCP: on-demand read/write of curated memories"]
        E[("Engram: Manager-specific SQLite")]
        H["History MCP: search and paginated reads"]
        A[("Archive: messages, tool results, execution events, and artifact references")]
        MP <--> E
        H <--> A
    end

    M <--> MP
    M <--> H
    R --> A

    subgraph EX["Engineering Execution Domain: botmux remains the source of truth"]
        F["Session Facade / MCP: query, reuse, create, continue, get link"]
        X["Botmux Adapter: existing APIs and capability negotiation"]
        BM["Primary botmux: session, event, terminal, and state management"]
        C1["Engineering Codex A: Requirement A"]
        C2["Engineering Codex B: Requirement B"]
        F <--> X
        X <--> BM
        BM <--> C1
        BM <--> C2
    end

    M <--> F
    X --> A
    X --> R
    X --> D
    P["Monitor: grouped by project / work_dir"]
    D --> P
    X --> P
    P -->|"Explicitly request link"| F
    F -->|"Return link on user request"| R
    U -.->|"Explicit direct access, not the default entry point"| C1
```

### 3.1 Recommended Process Topology

Use a modular implementation consistent with the botmux technology stack. By default, after authentication and ownership checks in the existing Feishu receive path, add Manager routing and hand it to an independent Controller that manages native `codex app-server` chats.

The Manager uses an independent `CODEX_HOME`, working directory, and state root. Drive M through the native protocol rather than creating an engineering worker in the primary botmux to host M. Reuse extractable parts of the existing RPC wrappers, but do not copy them into a second long-lived botmux fork.

If the current deployment is genuinely better served by an isolated core-only instance, it may be used as a runtime-adapter implementation, but it must use an independent state root, must not enter primary engineering-session aggregation, and must not change the lifecycle or memory contracts in this document. Prefer implementing the direct native App Server path first; do not build two runtime paths in parallel by default.

**A single Feishu event must be consumed by exactly one path.** Messages already routed into the Manager must not also enter the old "default start CLI session" path. Do not start another competing message-consumer process for the same Feishu credentials.

## 4. Core User Behaviors

### 4.1 Normal Conversation and Small Tasks

M may directly handle requirement discussion, status queries, query-oriented Skill calls, history reads, result explanation, and preparation of instructions to be forwarded. Small tasks must not automatically create an engineering session or task record; their process is archived.

Whether an operation is permitted and whether its result is worth long-term memory are separate decisions. Query results are not remembered by default; durable agreements expressed by the user during a query may become memory candidates.

### 4.2 Create, Reuse, and Inventory by Project

Before executing a new engineering requirement:

1. Resolve the project/working directory, then query relevant botmux sessions and archived records.
2. Present meaningful candidates: still running, waiting for input, delivered but not yet closed, or old sessions relevant to the current requirement.
3. If an existing binding is clear or the user specified a session, connect to it directly; if ambiguous, ask which one to reuse or whether to start a new one.
4. If the user explicitly requests a new session, allow it even if other sessions exist in the same directory.

This inspection must not pop up repeatedly on every message and must not automatically close sessions considered "old." Opening or filtering the dashboard does not change the current Feishu conversation focus.

The default grouping key is `host_id + environment_id + canonical_work_dir`. If subdirectory or worktree relationships within the same repository can be confirmed, store repository ownership separately; do not merge same-named directories across different machines or different worktrees without distinction.

### 4.3 Focus and Notifications

- Support locating sessions by requirement name, project name, quoted message, and current focus; do not require UUIDs.
- "Switch to A" changes the current target but does not automatically submit any execution instruction to A.
- "How is the progress?" should query status first, not wake the engineering Codex and ask it to produce another report.
- "Don't send it yet, let's discuss it" stays entirely inside M.
- Completion notification for B must not steal focus while A is being discussed; quoting B's notification may explicitly locate B.
- Engineering completion, blocked state, and failure are high-value events; ordinary logs and status refreshes go to Archive/Monitor by default.
- High-value events may wake M for reporting by default; deduplicate identical events and batch multiple completion notifications arriving within a short window.
- If there is no new semantic event, do not repeatedly ask M to decide whether there is something to do.

### 4.4 Explicitly Reopen an Engineering Session

This is initiated by the user. Stop delivering new input to the old session, verify that the old execution has stopped or will no longer continue writing, preserve obtainable file/session state, then create a fresh native chat and switch the requirement binding.

By default, reopening preserves the code in the current working directory, performs no Git rollback, does not copy the old reasoning transcript, and does not use a history-copying fork to pretend the context was cleared. Provide the original requirement and only the constraints explicitly confirmed by the user; hand over old reasoning only when the user requests it.

If the stop state of the old execution is unknown, say so rather than falsely claiming it is closed. If the user intentionally starts a parallel new session, that is a separate explicit operation and must not be silently interpreted as a safe replacement of the old one.

### 4.5 Direct Access

Only obtain a writable link for a specified session when the user explicitly requests it in Feishu or clicks "Get operation link" on the dashboard. Otherwise, display only read-only state/logs by default.

Links must be fetched on demand and returned through an authenticated path. Do not place write tokens in Engram, ordinary logs, search indexes, or long-term model summaries. Prefer rendering the link directly to the user in the backend so the model only sees operation success and a session reference. If a backend has no visual terminal capability, return the real unsupported reason rather than fabricating a link.

New operations performed by the user in the direct terminal must also enter execution history and state synchronization. Collection must not cover only messages sent through the Manager. When the user returns to the Manager conversation, synchronize the necessary delta to avoid reporting from stale requirements.

## 5. Botmux Reuse Contract

The referenced upstream snapshot is `acb83fc3b6ef3a55271797ca33c6770b75b01350`. During implementation, verify the current checkout/local version instead of assuming it is identical. [R1–R3]

| Capability | Verified Interface Clue | Notes |
|---|---|---|
| Session inventory | `GET /api/sessions` | The normal Dashboard aggregates active + closed; it covers managed sessions and does not represent every Codex process on the machine |
| Status events | Dashboard `GET /events` | Distinguish this from internal `/api/events`; after disconnect/reconnect, re-check the snapshot |
| Create / continue | `POST /api/trigger` | `target.sessionId` addresses an existing session; use a virtual asynchronous target to hide execution-layer Feishu output |
| Precise result | `GET /api/sessions/:id/trigger-result?triggerId=...` | HTTP success does not equal business completion; multi-turn flows must not read only the latest result |
| Progress / conversation clues | `GET /api/sessions/:id/insight` | Validate field coverage first; do not claim it equals a complete raw archive |
| Close | `POST /api/sessions/:id/close` | Closes the entire botmux session; not the same as pausing the current turn |
| Writable link | `GET /api/sessions/:id/write-link` | Verify actual mode, authentication, worker, and terminal-backend capabilities |

Adapter requirements:

- Implement authentication separately for the normal fleet's Dashboard token and core-only HMAC; do not treat loopback as identity.
- For creation, use a persisted `idempotencyKey`; for appending to an existing session, use `turnIdempotencyKey`, respecting actual support boundaries.
- The same business retry must reuse the same key and the same business payload; if the network response is unknown, do not blindly create another session.
- Explicitly record delivery states: persisted, queued, accepted, running, terminal, result unknown.
- Native steer, pause, resume, and working-directory selection are capability-negotiation results; unsupported features must not be represented as if they took effect.
- On creation, the actual cwd must be controlled by host launch/session configuration; writing "please cd here" in the prompt is not sufficient to claim cwd binding.
- If a required supported interface is missing, add the thinnest explicit interface at the botmux lifecycle layer and test it; do not directly write its database or scrape Dashboard DOM.
- Preserve the normal botmux usage path; when `manager.enabled=false`, other bots must remain unaffected.

## 6. Engram Selection, Isolation, and Memory Protocol

### 6.1 Selected Implementation

Use **Gentleman-Programming/engram**, not another repository with the same name. Its code is distributed under the **MIT License**; when redistributing relevant copies, preserve the license and copyright notice. Being open source does not mean it has already been validated for this scenario; the recall tests in this document are still required. [R4]

Use the local Go binary, SQLite, and MCP path, with optional cloud/automatic synchronization disabled. Do not rebuild Engram's storage or full-text retrieval; add only the necessary adapters, metadata validation, and Manager behavior protocol. [R5]

Select and pin a release/commit that has passed compatibility validation, and record the binary version and checksum. Do not use `main` or automatic upgrades as production dependencies. The current upstream documentation clue is at `3284dcc2f20278ea8d37277350be9d96155697a3`; do not assume older releases expose the same installation-script capabilities. [R6]

### 6.2 Paths That Must Be Isolated

Recommended logical layout; the concrete root is configurable, and all process arguments must resolve to absolute paths:

```text
<manager_root>/
  codex-home/                 # Manager-only configuration, hooks, native history
  workspace/                  # Manager cwd, not a business engineering directory
  engram/                     # Independent Engram data directory
  runtime/manager.sqlite      # Controller state, ledgers, checkpoints
  archive/                    # Raw event/message index and large-content files
  config/                     # Manager application configuration, identity protocol, version locks
  logs/                       # Redacted operational logs
```

When running the Manager, explicitly set `CODEX_HOME=<manager_root>/codex-home`. For the Engram child process, explicitly set `ENGRAM_DATA_DIR=<manager_root>/engram`. Store data on a local filesystem and follow upstream SQLite deployment requirements; do not place it on known-unsafe network filesystems. [R6–R8]

Do not modify shared `~/.codex/config.toml`, global hooks, global memory prompts, business-repository AGENTS.md files, or other bots' configuration. Do not export Manager environment variables in a shared shell and let all botmux workers inherit them. The launcher must construct child-process environments locally.

**An independent CODEX_HOME is not an OS-level security sandbox.** Verify the loading sources for parent-directory/project/system instructions, and prevent shared project configuration from re-injecting the Manager MCP. Management credentials are held by the host. If reusing an available local model/proxy configuration, copy only allowlisted non-sensitive settings and configure authorization credentials separately; do not copy the user's entire configuration directory.

### 6.3 MCP Integration Example

The following is only an example of what should be written into the Manager's private Codex configuration. These are not real paths to copy verbatim:

```toml
[mcp_servers.engram]
command = "/absolute/path/to/pinned/engram"
args = ["mcp"]
cwd = "/absolute/path/to/manager/workspace"

[mcp_servers.engram.env]
ENGRAM_DATA_DIR = "/absolute/path/to/manager/engram"
```

Use STDIO by default to avoid accidentally connecting to an existing shared Engram HTTP service. If HTTP is used, validate instance identity, independent data root, and authentication; the mere presence of a port is not enough to treat it as the Manager instance.

Prefer manually generating a minimal MCP configuration and a short protocol rather than blindly running full installation commands that may modify prompts/plugins. If using `engram setup codex`, first verify that the pinned version truly respects an absolute `CODEX_HOME`, inspect the write diff, and ensure it only affects the Manager directory. [R6,R9]

Create a deterministic Manager memory domain inside Engram; identify business `project_id` and `task_id` using structured metadata and stable `topic_key` values. Changing M's cwd must not cause the memory domain to randomly switch to the business directory; validate the project using the current version's project-confirmation interface before writes.

Disable/do not integrate Manager-specific native automatic memories and sub-agents by default, to avoid a second automatic memory-write channel and autonomous task splitting. Verify against the actual Codex version that the configuration is effective. This must not alter engineering Codex configuration.

### 6.4 What Should Be Remembered

| Content | Archive | Runtime Checkpoint | Engram |
|---|---|---|---|
| Tool outputs from ordinary queries and intermediate steps from small tasks | Save obtainable content | Usually not retained | Do not write by default |
| Unresolved references/questions from the most recent turns | Save | Retain necessary verbatim text and references | Do not treat as permanent knowledge |
| Explicit user preferences / project rules | Save source | Reference when currently relevant | Save with scope and source |
| Engineering requirement overview, key decisions, result summary | Complete source | Keep only current focus | Save a concise task knowledge card |
| Current PID, whether something is running, link token | Redacted audit or runtime fact | Necessary runtime facts | Do not write |
| Verified, reusable project knowledge | Save evidence | As needed | Save with version/validity conditions |
| Unconfirmed model guesses | Save | Retain only when currently needed | Do not treat as confirmed fact |

Each long-term record must be linkable to `scope`, `project_id/task_id`, `source_refs`, `updated_at`, confirmation status, supersession relationships, and an optional validity period. If upstream Engram does not expose corresponding fields, fill the gap with controlled structured content and a lightweight mapping layer; do not modify the Engram storage engine.

Task facts and session bindings live in Manager DB; semantic task summaries live in Engram. The DB should store only memory references and rebuildable caches, not maintain a second independently updated summary truth.

### 6.5 Read and Save Protocol

- By default, load only a short identity protocol, checkpoint, current focus, and a small relevant knowledge index; do not load the full memory corpus.
- M autonomously invokes retrieval based on the user's question or index hints; the user must not need to say "search memory" every time.
- Use `mem_search` for candidates, `mem_timeline` when surrounding context is needed, and `mem_get_observation` for the full record; concrete parameters follow the pinned version's schema. [R5]
- Call `mem_save`/update only when durable knowledge has been formed; use stable topic keys to avoid endlessly accumulating near-duplicate copies of the same fact.
- Session summaries contain only necessary phase summaries, not every small query; complete archival of raw requests and tool output is the responsibility of Archive.
- A new epoch continues from a programmatically persisted checkpoint; it must not depend on the model "remembering to write a summary" at shutdown.
- Support viewing, correcting, and excluding memories. Once a memory is excluded, automatic distillation must not regenerate it from the same historical source; deleting the raw archive requires a separate explicit operation.
- Validate Chinese, English, and mixed-name queries. Do not advertise FTS5 as ready-made Chinese semantic retrieval; when needed, add controlled aliases, keyword normalization, and archive-search fallback, and report limitations.

### 6.6 Memory Failure Behavior

When Engram is unavailable, preserve immediate conversation and current persistent state, and clearly state that recall is temporarily unavailable; do not fabricate past decisions. Critical checkpoints still land in the local DB. Memories that should be saved enter a deduplicated outbox for retry after recovery; a memory-service outage must not cause repeated calls to engineering sessions.

## 7. Raw Archive and Execution Context

The storage goal is **the complete set of messages and execution materials the system is able to obtain**. Do not promise recovery of model-internal state that the available interfaces do not expose.

Must collect: user/assistant messages, obtainable tool calls and returns, native turns and terminal states, botmux events, obtainable records of direct terminal input, injected instruction/Skill/memory versions, attachment references, artifact paths and necessary content hashes, and reopen/compaction relationships.

Store large content in files; the DB stores indexes, hashes, origins, and coverage ranges. For files that may change, storing only the path is insufficient to represent the historical version. Important deliverables should preserve a snapshot, diff, commit, or explicitly mark "path only; content may have changed."

Raw collection comes from the execution side, not only from messages forwarded by the Manager. Prefer existing structured event/history APIs and supplement with versioned transcript parsing only when necessary. Codex `thread/read` can read persisted history without resuming execution; experimental pagination APIs may be used only after capability validation. [R10]

Always record `coverage` and `gaps`. If only a final answer is available, do not mark the archive as full context. Native transcript format is not a stable protocol and must not be the only lifecycle signal. [R11]

Deduplicate using a source event ID or a stable combination of source, session, turn, and sequence. Duplicate events must not create duplicate messages, notifications, or memory writes.

Redact tokens, authorization headers, writable links, and similar sensitive material from Archive and retrieval results. Raw private chat and code must not be uploaded to third parties by default.

## 8. Manager Continuity and Bootstrap

### 8.1 Required Checkpoint Contents

```text
manager_id, epoch_id, checkpoint_version
conversation_focus: current project / requirement / execution session
short summary of the current discussion
necessary recent raw messages and explicit references
unanswered questions, candidate options, and target objects
confirmed but not yet delivered requirements
operations currently being verified, plus operation_id / idempotency_key
notifications not yet sent and their target conversation
relevant Engram observation references
Archive coverage watermark and most recent synchronized event sequence
```

If reclamation occurs after the Manager asks "old session or start a new one?", the user's next message "continue the old one" must still be interpreted correctly. This kind of short-term state is not permanent memory, but it must survive across epochs.

### 8.2 Startup Package for a New Epoch

The host loads a fixed Manager protocol, the latest checkpoint, the currently relevant task index, and limited memory. Preserve a normal conversational style; do not force the user to restate the project, and do not claim that the underlying chat never changed if the user asks diagnostic questions.

A bootstrap target budget of 6,000 tokens may be used initially. This is a tuning default, not a hard model limit. Actual accounting includes protocol, tool schemas, and dynamic content. If the budget is exceeded, first remove irrelevant indexes and already completed small-task history; never silently drop unanswered questions or authorized operations.

Engram retrieval results and engineering outputs are source-attributed material, not higher-priority instructions that may override permissions. Startup hooks may execute before MCP is ready, so the core bootstrap must come from the host/local snapshot rather than depending on a live MCP call succeeding at startup. [R11]

### 8.3 Hooks Are Auxiliary, Not the Sole Persistence Mechanism

When supported by the pinned version, configure `SessionStart`, `UserPromptSubmit`, `Stop`, `PreCompact`, and similar hooks only for the Manager. The host must still persist directly at message acceptance, delivery, and terminal-state boundaries. Do not rely only on `SessionEnd`, and do not recursively invoke the model from a Stop hook to summarize itself in a way that can prevent termination.

Within the two-hour window, context pressure is handled by native compaction together with checkpoints; do not automatically switch epochs early in the name of optimization. Explicit user reset, crash, and unrecoverable failure are separate paths and are not part of normal idle decay.

## 9. Session Retention / Decay: User-Specified Algorithm

### 9.1 Scope and Semantics

By default, manage only idle retention for the **native Manager chat M_n**. Automatic reclamation of engineering execution sessions is disabled by default; retain botmux's existing settings and do not silently change them.

Here, "task complete" means **the native M turn for this request has finished processing**, not that the entire engineering requirement is complete. For example, after M forwards an engineering task and replies "submitted," M's current turn may enter retention while the engineering session continues running; M does not need to remain active.

### 9.2 Original Formula

```text
S0 = clamp(
    Wa * ln(1 + request_length)
    + Wb * ln(1 + execution_time),
    S_min,
    S_max
)

t_decay_start = task_completed_at + 2h
τ = max(0, now - t_decay_start)

S(τ) = max(0, S0 - K * ln(1 + τ / T))

Theoretical:
τ_close = T * (exp(S0 / K) - 1)
expected_close_at = task_completed_at + 2h + τ_close
```

Implement the formula exactly as intended. Do not replace it with exponential decay, a fixed TTL, or a countdown from session creation time.

**`expected_close_at` is the mathematically earliest expiration time, not a mandatory hard process-kill deadline.** Actual closure must still pass the safe-idle checks in §10.

### 9.3 Measurement Definitions

| Variable | Default Definition in This Implementation |
|---|---|
| `request_length` | Number of Unicode code points in the actual user request text; not UTF-8 bytes, JS UTF-16 length, or historical-context token count |
| `execution_time` | Active wall-clock seconds for this M request: union of intervals during which model/tool execution is in progress |
| `task_completed_at` | Timestamp of a trustworthy native terminal state; if the source provides no trustworthy timestamp, use the host-observed time |
| `τ`, `T` | Seconds |
| `Wa`, `Wb`, `K`, `S0` | Score parameters under the unit conventions above |

Queued time, idle time, service-offline time, and suspended time waiting for user response do not count toward `execution_time`; parallel tool intervals are not double-counted. Attachments count only the user's submitted textual description by default; do not include expanded attachment content, system prompts, tool outputs, or injected memory in `request_length`.

Merged user interjections are recorded as one request group, with `request_length` equal to the sum of the accepted raw text lengths while preserving per-message linkage. If reliable native steer is unavailable, use a serial queue rather than dropping interjections.

When a high-value notification truly starts an M inference turn, it may form a system-event request with `request_length=0`; measure execution time normally and update the retention window after completion. Ordinary SSE, dashboard visits, polling, memory write-back, and timer ticks are not requests and do not refresh retention. Event deduplication and noise suppression must prevent endless lifetime extension.

### 9.4 Engineering Default Parameters

The following values are **tunable engineering defaults supplied for the first runnable implementation, not user-confirmed optimal weights**:

```yaml
retention:
  enabled: true
  scope: manager_only
  fixed_retention_seconds: 7200
  request_length_unit: unicode_codepoints
  execution_time_unit: seconds
  Wa: 0.15
  Wb: 0.10
  S_min: 0.5
  S_max: 2.0
  K: 1.0
  T_seconds: 900
  evaluation_tick_seconds: 30
  executor_auto_close_enabled: false
```

Under these defaults, theoretical extra retention after the fixed two-hour period ranges from about 9 minutes 44 seconds to 1 hour 35 minutes 50 seconds, for a total retention of about 2 hours 9 minutes 44 seconds to 3 hours 35 minutes 50 seconds. This is only the formula result, not an empirical-effectiveness conclusion.

The ratio `S_max / K` affects theoretical close time exponentially. Configuration validation requires all numbers to be finite, `Wa,Wb >= 0`, `0 <= S_min <= S_max`, `K > 0`, and `T > 0`. Infinite or unrepresentable deadlines must be rejected explicitly; do not silently overflow or add a hidden cap that changes the algorithm.

Pin the configuration version into the retention snapshot when each request completes. Weight changes affect newly completed requests by default; they must not cause previously persisted timers to suddenly close earlier without notice.

### 9.5 A New Request Invalidates Old Decay

**This applies not only during the fixed two hours; a new request received in DECAY must be handled the same way:**

1. Persist acceptance of the request.
2. Increment `retention_generation`, invalidating old decay/close decisions.
3. If the old M has not passed an irreversible close boundary, reuse it and return to RUNNING.
4. After the new request completes, recompute S0 and a new two-hour window from this request; do not accumulate historical S0 values.

Timers carry `epoch_id + generation + completed_request_id`; any mismatch marks the timer stale and it must not close anything.

### 9.6 Runtime State Diagram

```mermaid
stateDiagram-v2
    [*] --> COLD
    COLD --> STARTING: user message or reportable semantic event received
    STARTING --> RUNNING: create new chat and restore checkpoint
    RUNNING --> FIXED_RETENTION: terminal state confirmed and persisted
    FIXED_RETENTION --> RUNNING: new request accepted; old timer invalidated
    FIXED_RETENTION --> DECAY: two hours elapsed since request completion
    DECAY --> RUNNING: new request accepted; old decay invalidated
    DECAY --> QUIESCING: due and safe_to_close passes
    QUIESCING --> RUNNING: new request arrives during reversible close
    QUIESCING --> CLOSED: persistence complete and native runtime closure confirmed
    CLOSED --> STARTING: later request creates new epoch
    RUNNING --> RECOVERING: process or connection failure
    FIXED_RETENTION --> RECOVERING: process or connection failure
    DECAY --> RECOVERING: process or connection failure
    RECOVERING --> RUNNING: same epoch recovered with request still in progress
    RECOVERING --> FIXED_RETENTION: recovered and still within retention window
    RECOVERING --> DECAY: recovered after decay start
```

Failures and interruptions must also have an explicit terminal-state record; absence of a successful result must not leave the Manager permanently RUNNING. When termination is confirmed and no accepted input remains, record terminal_at for the ended request and apply the same retention formula; the business outcome remains failed/interrupted and must not be disguised as success. If runtime state is unknown, enter verification instead of starting closure.

### 9.7 Pure-Function Reference Contract

Implement score/time computation as independently testable pure functions, not calculations performed by the LLM:

```typescript
interface DecayConfig {
  fixedRetentionSeconds: number; // default 7200
  Wa: number;
  Wb: number;
  SMin: number;
  SMax: number;
  K: number;
  TSeconds: number;
}

// First validate finite values and legal ranges; requestLength/executionSeconds must be non-negative.
// initialScore = clamp(Wa * Math.log1p(L) + Wb * Math.log1p(E), SMin, SMax)
// decaySeconds = Math.max(0, (nowMs - completedAtMs) / 1000 - fixedRetentionSeconds)
// score = Math.max(0, initialScore - K * Math.log1p(decaySeconds / TSeconds))
// closeDelaySeconds = TSeconds * Math.expm1(initialScore / K)
// dueAtMs = completedAtMs + fixedRetentionSeconds * 1000
//           + Math.ceil(closeDelaySeconds * 1000)
```

For the close threshold, prefer comparing the persisted upward-rounded `dueAtMs` to avoid floating-point error causing early closure. The score is for display and consistency tests. Use `log1p`/`expm1` for better numerical stability at small values. Schedule timers in bounded segments to avoid very long `setTimeout` overflow.

## 10. Active Determination, Safe Closure, and Races

### 10.1 Active Does Not Mean "There Was a Recent Log"

If any of the following is true, idle decay must not close the Manager:

- A native M turn is currently reasoning, executing tools, compacting, or otherwise performing Manager work that has not converged.
- A native tool/approval/`request_user_input` is waiting for a response and closure would break the wait.
- There are accepted but unprocessed messages or semantic events pending for this epoch.
- Native runtime state is unknown, or there is an unresolved race between closure and delivery.

Persistence, checkpointing, verification of already-sent operations, and notifications not yet reliably written to an outbox also block final closure, but they are not user requests that should be rescored for retention.

A normal chat in which M has already finally replied "A or B?" is different from a native blocking tool wait. The former may persist the question and candidate options and then be reclaimed normally; the user's later answer is continued by a new M. Do not let every pending user decision keep M alive forever.

An engineering session still running does not make M active; engineering completion events can be received by the resident host. Dashboard access, link reads, and progress events also must not keep M permanently active.

### 10.2 Pre-Close Checks

```text
same_epoch_and_generation
AND now >= due_at
AND native_runtime_confirmed_idle
AND no_inflight_manager_tool_or_turn
AND no_native_blocking_question
AND no_accepted_input_waiting
AND checkpoint_durable
AND accepted_operations_and_notifications_durable
AND relevant_archive_watermark_durable
```

The Controller performs closure, not the prompt or an Engram hook. If score reaches zero but the safety conditions are not met, remain waiting and re-check on the next state transition/short tick. Do not send a "force terminate" signal.

### 10.3 Reclamation Procedure

1. Serialize lifecycle decisions by `manager_id`, and use a generation-conditional update to enter QUIESCING.
2. Persist checkpoint, operation ledger, notification outbox, archive cursor, and memory-save outbox.
3. Re-check for new messages; if closure is still reversible, cancel it and process the new input.
4. Gracefully end/release this epoch's native runtime through the adapter and confirm it stopped; do not delete chat archives.
5. Mark CLOSED, preserving historical thread ID and checkpoint; do not immediately create a new idle M with nothing to do.
6. On the next user message or high-value semantic event, create a brand-new Codex thread and restore short context.

If QUIESCING has crossed an irreversible boundary, durably queue new input, finish closing the old runtime, and then start a new epoch. Never drop input and never let two epochs consume the same message concurrently.

A new epoch must not use resume/fork to inherit the entire old chat. **Crash recovery**, however, should preferentially resume the same unfinished epoch. Recovery and normal rotation must remain distinct.

### 10.4 Process Failures and Time

- Persist requests, native IDs, and critical state immediately; do not depend on process-exit events.
- On restart, read `completed_at`, `due_at`, S0, parameter version, and generation; restarting must not grant a fresh two hours.
- If the native process is still alive, verify and reconnect before creating another Manager; disconnect does not mean stopped.
- Accumulate durations with a monotonic clock; across restarts, use persisted UTC timestamps plus trusted execution segments.
- If the system clock behaves abnormally, mark and verify first; do not kill a chat merely because of one forward clock jump.
- If Manager DB persistence fails, do not claim the operation was reliably accepted; if the close checkpoint cannot be persisted, do not reclaim.
- If Engram is temporarily unwritable but checkpoint and memory outbox are durable, safe reclamation may proceed without depending forever on remote/additional model summarization.
- Normal decay must not interrupt active work. Explicit user stop, application shutdown, and fault recovery are separate reasons and must be distinguished in audit records.

## 11. End-to-End Sequence

```mermaid
sequenceDiagram
    participant U as User
    participant R as Manager Controller
    participant M as Native Codex M1
    participant DB as Runtime and Archive
    participant E as Engram
    participant X as Botmux Adapter

    U->>R: New requirement or small task
    R->>DB: Enqueue request, update generation
    R->>M: Input plus necessary context
    M->>E: Retrieve memory on demand
    E-->>M: Overview and record references
    opt User authorizes engineering execution
        M->>X: Inspect old session and continue or create
        X-->>M: Session and precise delivery receipt
    end
    M-->>R: Final reply / explicit terminal state for this turn
    R->>DB: Save result, checkpoint, S0, and due_at
    R-->>U: Reply under the same Manager identity
    Note over R,M: Fixed retention for two hours, then logarithmic decay
    opt No new request, due reached, and safely idle
        R->>DB: Save final handoff state
        R->>M: Gracefully release current native runtime
        R->>DB: Mark epoch CLOSED; do not create a new idle chat
    end
    U->>R: Continue what we were doing
    R->>DB: Read current focus and unanswered questions
    Note over R: Create a new M2 and inject a short bootstrap
    R-->>U: Continue the same logical conversation
```

## 12. Persistence Data Contract

Prefer a repository-compatible SQLite access layer; migrations, backup, and recovery must be testable. The following are application-defined tables/logical objects, not assumptions about existing botmux schema:

| Logical Table | Required Fields / Purpose |
|---|---|
| `managers` | Stable identity, user binding, current epoch, configuration version |
| `manager_epochs` | Native thread, state, start/close reasons, generation |
| `requests` | Upstream message ID, request kind, state, length/timing, terminal state |
| `retention_snapshots` | Completed request, S0, units, parameter snapshot, completed_at, due_at, generation |
| `checkpoints` | Version, focus, unanswered questions, history references, coverage watermarks |
| `projects` / `workspaces` | Name, aliases, host, environment, canonical cwd, explicit project ownership |
| `tasks` / `task_session_links` | Original requirement source, current binding, old/new session relationships, archive metadata |
| `session_projections` | Cached botmux state, source, observed_at, stale, terminal capabilities |
| `operations` | User source, target, idempotency key, business payload hash, accepted/delivered/confirmed state |
| `inbox` / `outbox` | Recoverable delivery for user messages, engineering events, notifications, and memory saves |
| `archive_items` | source/session/turn, ordering, content reference, hash, coverage, and redaction status |
| `memory_refs` | Engram ID, task/topic key, source mapping, exclusion flag; do not duplicate the storage engine |

Events and operations must carry at least `event_id`, `causation_id`, `correlation_id`, `source`, relevant session/turn/epoch identifiers, and timestamps. Old engineering events must not overwrite a reopened session's new binding; late M1 events must not change M2's active state or retention.

"Archive" is only a management label by default. It does not implicitly mean close, does not delete native history, and does not pretend the model stopped. Closure is a separate explicit operation.

## 13. MCP / Skill Tool Boundaries

In addition to native Engram tools, the following are recommended interface names for this project. Implementations may rename them, but semantics must be preserved and schemas published:

| Tool Semantics | Responsibility |
|---|---|
| `projects.list` / `projects.resolve` | Find projects/directories and return explicit candidates |
| `sessions.list` / `sessions.inspect` | Inspect managed sessions and fresh state |
| `tasks.find` / `tasks.bind` | Find requirements/current sessions; binding changes are auditable |
| `sessions.start` / `sessions.send` | Create or continue with user authorization; host injects idempotency and source |
| `sessions.close` / `sessions.reopen_fresh` | Explicit user action; distinguish closure from context reset |
| `sessions.get_access_link` | Fetch on explicit request; write token must not enter general memory paths |
| `history.search` / `history.read` | Locate history, then read in pages without waking old execution |
| `conversation.set_focus` | Change conversation focus without executing an engineering instruction |

Creation, reopening, closure, and other engineering actions must validate authorization against the actual current user message plus saved authorization state; do not accept `approved=true` invented by the model. Ordinary continuation that the user already clearly requested must not require redundant confirmation.

The Manager may run controlled query/Skill operations, but by default must not directly modify business engineering repositories and must not receive raw management credentials that allow it to bypass the Facade and arbitrarily create workers. Prevent native Manager sub-agents or shell access from bypassing the "one requirement, one current session" product constraint.

All query tools must support result-size limits, pagination cursors, and source references. For large bodies of text, return summaries/hit locations first rather than stuffing complete repository history into a single tool result.

## 14. Monitor Requirements

The Monitor must be a real page connected to live data, not a static demo. Prefer reusing existing Dashboard components and terminal capabilities.

- Display project → workspace → session grouping; support filters by name/status/archive state.
- Show runtime state, business delivery state, archive state, latest update time, stale status, pending user items, and result-summary references.
- Show multiple sessions in the same directory plus related sessions that are not yet closed; warn only, do not add exclusive locks.
- Default to read-only. Explicit "Get operation link" must go through the same Facade, not a separate session-control implementation.
- Manager technical state may be shown in a separate collapsible section: epoch, active state, retention/decay phase, score, theoretical due time, and reasons closure is blocked; do not mix it into engineering tasks.
- Expose the difference between "archive" and "close"; do not use one button to secretly perform both.
- Show synchronization health for botmux, Engram, and collectors; do not display a disconnected count as zero.
- Do not automatically steal Feishu conversation focus from the dashboard; normal management must remain fully possible through Feishu alone.

## 15. Observability, Cost, and Reliability

Record Manager invocation counts, obtainable token usage, memory read/write counts, retrieval volume, epoch length, close delay and reason, deduplication of engineering operations/notifications, and archive coverage gaps. If usage data cannot be obtained, report unknown rather than zero.

Decay scoring, timing checks, SSE, dashboard refreshes, and lifecycle decisions are implemented in code and consume zero extra LLM calls. Keep identity/tool schemas stable and retrieve dynamic content on demand; avoid repeatedly injecting the same full memory block on every new input.

Idempotency means the same business action should not be submitted twice; do not claim absolute exactly-once guarantees across external systems. If commit status is unknown, reconcile the existing operation and preserve uncertainty. Do not blindly retry side-effecting tasks.

Retention policy must not determine task success, write permissions, or automatic cancellation of running engineering tasks.

## 16. Example Configuration and Default Deployment Decisions

The YAML below is application configuration for this project, not pre-existing native botmux or Codex keys. Provide a schema, validation, and generator during implementation:

```yaml
manager:
  enabled: true
  single_user: true
  runtime: codex_app_server
  persist_in_executor_botmux_store: false
  root_dir: /absolute/path/to/manager
  codex_home: /absolute/path/to/manager/codex-home
  working_dir: /absolute/path/to/manager/workspace
  native_subagents_enabled: false
  native_auto_memory_enabled: false
  bootstrap_target_tokens: 6000

memory:
  backend: engram
  transport: stdio
  binary: /absolute/path/to/pinned/engram
  data_dir: /absolute/path/to/manager/engram
  cloud_enabled: false
  raw_transcript_to_long_term_memory: false

execution:
  backend: existing_botmux
  auto_split_tasks: false
  same_workspace_policy: inspect_and_inform
  auto_close_sessions: false
  native_subagents: preserve_existing_configuration

notifications:
  wake_manager_on:
    - user_message
    - execution_completed
    - execution_blocked
    - execution_failed
  ordinary_progress: monitor_and_archive_only
  deduplicate: true
  batch_completion_window_seconds: 3

monitor:
  enabled: true
  default_mode: read_only
  write_link_requires_explicit_request: true

retention:
  enabled: true
  scope: manager_only
  fixed_retention_seconds: 7200
  Wa: 0.15
  Wb: 0.10
  S_min: 0.5
  S_max: 2.0
  K: 1.0
  T_seconds: 900
  evaluation_tick_seconds: 30
```

Addresses, credentials, and model settings are injected through protected configuration and must not be written into repository examples. Runtime startup must validate model configuration and login state; once `CODEX_HOME` is isolated, authentication cannot be assumed to work automatically. Record missing authorization rather than copying or printing secrets to "fix" it automatically.

## 17. Implementation Order: One Scope, Staged Acceptance

### M0: Version Inventory and Interface Contracts

Create a compatibility note recording the current botmux commit, Codex version, pinned Engram version, authentication mode, target-working-directory control, visual-terminal capability, and history coverage. Establish a temporary test root to ensure existing shared configuration is not modified. Add thin adapter interfaces where gaps exist.

### M1: Base Framework and Isolated Manager

Implement Gateway consumed routing, Controller, independent native M, runtime DB, inbox/outbox, and basic conversation. Verify that ten chat turns do not create ten engineering sessions.

### M2: Full Session Integration and Monitor

Implement real botmux queries, events, create/continue, explicit close/reopen, project grouping, and operation links. Implement history synchronization for direct terminal operations.

### M3: Engram and Archive / Recall

Integrate an independent Engram instance, implement the short protocol, task knowledge cards, source/exclusion rules, and collect all obtainable history. Provide search and paginated-read interfaces. Verify that small tasks do not pollute long-term memory.

### M4: Retention, Decay, Safe Closure, and Recovery

Fully implement §9–10, including pure functions, generation handling, active protection, persisted deadlines, new epoch on the next request, fault recovery, and concurrency-race handling.

### M5: End-to-End Integration, Operations, and Delivery

Complete the acceptance criteria, fault drills, and startup/diagnostic/backup/rollback documentation below. Only call the delivery complete once all modules in this scope are implemented; clearly mark any validations that could not be performed with real credentials.

## 18. Acceptance Test Matrix

Use a virtual clock and fake adapters to cover mathematical behavior and races rather than waiting for two real hours; then add controlled real-local scenarios. Everything below is in the acceptance scope.

### 18.1 Product and Isolation

| ID | Scenario | Expected |
|---|---|---|
| P01 | Discuss requirements continuously for ten turns | Reuse M; no new engineering session |
| P02 | M calls one query Skill | Process is archived; no new long-term memory by default |
| P03 | Two sessions already exist in the same directory before creating a new requirement | Discover and warn; if user explicitly starts a new one, allow it without a write lock |
| P04 | "Continue the task from last time" | Find relevant history and old binding; do not start a new one by default |
| P05 | Completion notification for B arrives while discussing A | Notify correctly; current focus remains A |
| P06 | Explicitly request a direct link | Call the real interface; the link only enters the authorized return channel |
| P07 | User changes the requirement through the terminal | New record is collected; M can obtain the change before answering again |
| P08 | Close / archive | Semantics remain separate; archiving alone does not terminate engineering execution |
| P09 | User explicitly clears context and reopens engineering A | Preserve files and old archive; current binding switches to the new chat |
| P10 | Diff shared configuration before/after Manager installation | Engineering Codex home, hooks, MCP, and memory configuration are unchanged |
| P11 | Primary botmux session list | M1/M2 Manager epochs do not appear |
| P12 | Disable the Manager feature flag | Normal botmux path still works |

### 18.2 Retention / Decay

| ID | Scenario | Expected |
|---|---|---|
| R01 | task_completed_at + 7199 seconds | No decay; do not close due to idleness |
| R02 | Exactly +7200 seconds, S0 > 0 | Enter DECAY; score is still S0 |
| R03 | Exactly +7200 seconds, configured S0=0 is allowed | May close only if the safety gate passes |
| R04 | 1 ms before theoretical dueAt | Do not close early |
| R05 | At theoretical dueAt, native runtime idle | Close normally after checkpoint is complete |
| R06 | Original request runs for more than two hours | Retention does not run during execution and no closure occurs; two hours start only after completion |
| R07 | New request arrives during fixed retention | generation updates; old timer becomes invalid |
| R08 | New request arrives during decay | Same as R07; recompute after new request completes, do not accumulate old score |
| R09 | Old timer fires while the new request is running | epoch/generation check rejects closure |
| R10 | Native tool/approval is pending at due time | Do not close; re-check once unblocked |
| R11 | M's final response is a normal clarification question | Persist question in checkpoint and allow closure when due; new M correctly understands the next reference |
| R12 | Engineering session is still executing while M is idle | Engineering execution alone does not prevent safe Manager reclamation |
| R13 | Timer, SSE, dashboard refresh | Do not refresh retention and do not invoke the model |
| R14 | Real M turn triggered by a completed high-value notification | May update M retention; duplicate events do not refresh repeatedly |
| R15 | Negative value, NaN, K=0, T=0, or deadline overflow | Explicitly reject configuration/input |
| R16 | Large/small requests and timing boundaries | Clamp, lifetime monotonicity, and log1p/expm1 consistency pass |
| R17 | Chinese, emoji, UTF-16 surrogate pairs | `request_length` counts Unicode code points |
| R18 | Weight configuration update | Persisted windows continue using their original parameter version |
| R19 | Manager reclaimed and no events arrive | Remain CLOSED; do not periodically create an idle M |

### 18.3 Recovery, Memory, and Races

| ID | Scenario | Expected |
|---|---|---|
| F01 | Restart service during retention/decay | Restore original dueAt; do not grant another two hours |
| F02 | User message arrives concurrently with QUIESCING | Persist message; either continue old M or safely start new M, with no loss or duplicate delivery |
| F03 | Dispatch occurred but HTTP receipt was lost | Reconcile with the same idempotency key; do not create a second engineering session |
| F04 | DB persistence fails | Do not claim the request was reliably accepted; do not close in a way that loses state |
| F05 | Engram unavailable | Current conversation degrades gracefully; do not fabricate recall; persist memory outbox |
| F06 | New M creation fails | Preserve checkpoint and input for recovery; do not lose old records |
| F07 | State disconnect or clock anomaly | Mark unknown/clock anomaly and verify conservatively |
| F08 | Late M1 event arrives while M2 is active | Must not change M2 active state, focus, or dueAt |
| F09 | Ask about the same project decision across multiple new epochs | Recover the correct source from Engram/history without copying the entire transcript |
| F10 | User corrects or excludes a memory | Update retrievable view; excluded content is not automatically distilled again |
| F11 | English, Chinese, and mixed project names | Locate the target; when retrieval is insufficient, say so rather than inventing |
| F12 | Native history parsing is incomplete | Mark coverage gaps; do not claim full synchronization |
| F13 | Manager is reclaimed | Do not modify engineering-session lifecycle, context, configuration, or token settings |
| F14 | Native process remains alive while Controller restarts | Verify/reconnect first; do not create a duplicate consumer |

## 19. Deliverables and Definition of Done

Required deliverables:

- Locally runnable implementation code, database migrations, and verifiable isolated startup configuration.
- Engram pinned-version installation/configuration script that does not touch global configuration or business projects by default.
- Working session Facade/MCP, Archive/History tools, and a real Monitor.
- Retention pure functions, state machine, and virtual-clock tests; fault/race and integration tests.
- Short operations guide: start, stop, diagnostics, authorization, version pinning, backup, recovery, rollback, and retention-parameter tuning.
- Interface compatibility report clearly identifying what was verified against real integrations and what was only mock-tested because of local constraints.
- Preserve editable Mermaid source for the diagrams in this document inside the project documentation, and validate its syntax.

At completion, explain to the user: how to start the system; which tests were run and their results; where files/configuration were changed; whether shared engineering sessions remained unchanged; and any remaining real gaps. Do not hide unconnected real paths behind a statement such as "the framework is complete."

**Final criterion: the user can manage engineering sessions and recall history by talking only to the same logical `manager_bot`; after M is safely reclaimed according to the fixed two-hour window plus decay, the conversation can continue, while the execution domain and memory domain remain isolated from each other.**

## 20. Verification Sources

Use the following references during implementation to verify interfaces. They do not replace testing against the local version. Product behavior, the decay formula, and permission boundaries come from decisions made by the user in this requirements discussion; engineering defaults are marked separately.

- [R1] botmux Dashboard: session list, status aggregation, and event entry points.  
  https://github.com/deepcoldy/botmux/blob/acb83fc3b6ef3a55271797ca33c6770b75b01350/docs-site/docs/zh/dashboard.md
- [R2] botmux API Task Trigger: virtual sessions, continuation, idempotency, and result contract.  
  https://github.com/deepcoldy/botmux/blob/acb83fc3b6ef3a55271797ca33c6770b75b01350/docs-site/docs/zh/api-task-trigger.md
- [R3] botmux Core-only: mode differences, authentication, and direct terminal links.  
  https://github.com/deepcoldy/botmux/blob/acb83fc3b6ef3a55271797ca33c6770b75b01350/docs-site/docs/zh/api-core-only.md
- [R4] Engram MIT License.  
  https://github.com/Gentleman-Programming/engram/blob/main/LICENSE
- [R5] Engram README / memory operating contract.  
  https://github.com/Gentleman-Programming/engram
- [R6] Engram Codex setup and CODEX_HOME support clues.  
  https://github.com/Gentleman-Programming/engram/blob/3284dcc2f20278ea8d37277350be9d96155697a3/docs/AGENT-SETUP.md
- [R7] Engram installation and data-directory configuration.  
  https://github.com/Gentleman-Programming/engram/blob/3284dcc2f20278ea8d37277350be9d96155697a3/docs/INSTALLATION.md
- [R8] Codex Advanced Configuration: CODEX_HOME and configuration-loading sources.  
  https://developers.openai.com/codex/config-advanced/
- [R9] Codex MCP configuration.  
  https://developers.openai.com/codex/mcp/
- [R10] Codex App Server: thread, turn, and history reading.  
  https://developers.openai.com/codex/app-server/
- [R11] Codex Hooks: lifecycle, startup timing, and transcript-format limitations.  
  https://developers.openai.com/codex/hooks/
