# Dashes

**One assistant you can text. Give it an objective, close the laptop, and keep talking while it works.**

Target design. [docs/testing.md](docs/testing.md) says what works today, and [section 8](#8-what-the-build-settled) lists where the build differs from this plan. [FEATURES.md](FEATURES.md) is the v0.1 release checklist. See [release goals](ROADMAP.md#release-goals) for the proposed milestones and their completion criteria.

## 1. Dashes orchestrates general-purpose Pi agents

**A recurring Job is an objective, a workspace and a timer that sends an agent a message.** The agent decides how to do the work. Dashes remembers the agreement, wakes the agent, enforces its permissions and brings the result back to the main conversation.

- **Main agent** talks to the owner, clarifies intent when necessary, chooses a worker brief, model and tools within policy, and decides what deserves a text. It delegates substantial work immediately.
- **Dashes service** owns pairing, durable instructions, schedules, grants, workspaces, dispatch, usage limits, result routing and delivery.
- **Pi worker** plans and executes the task. From the first prototype it can use a shell, `curl`, files and its own scripts in an isolated workspace. It can test a solution, keep useful files and ask for a missing capability.

Start with one owner, Telegram, the owner’s existing T3 environment and one approved Pi model route. The owner can inspect main and worker threads in T3. Direct T3 chat is optional.

**Delegation is always asynchronous.** The main turn requests work and ends. The service launches an independent worker. Completion becomes a new event. The main agent never waits, polls or reserves a model slot for the lifetime of a worker.

### Example

> **You** — Check T3 releases every four hours. Tell me if the release notes mention changes to Pi extension permissions.
>
> **Dashes** — I’ll check every four hours and only text you if there’s something to do.
>
> **You** — While that runs, write a small program that compares two sample CSVs and test it.
>
> **Dashes** — I’ve started a separate task for the CSV comparison.

On each timer tick Dashes sends the first worker its brief and a short instruction to continue from its saved state. Pi can fetch releases with `curl`, record the last version, and write a comparison script if useful. The other worker can generate sample files, test its program and return a result without creating a timer. Neither needs a specialized integration.

No repository fields, release filters, GitHub polling code or CSV logic belong in Dashes. A difficult source might justify a Job-specific MCP server. Adding an objective that fits the available tools should require only a message.

## 2. First experiment and stop condition

### A. Bridge and conversation

Spend one or two days on the bridge in a disposable test environment with synthetic data, temporary test identities and no personal files or production credentials. Keep bridge secrets outside worker reach. Use a simple timer and throwaway workspace. This test alone cannot qualify unattended execution. Use a test bot, synthetic prompts, two empty projects, one approved Pi route and a tiny persistent delivery log. Record exact versions, available external tools, redacted event examples and observed results. Use T3 v0.1.16 as the documentation baseline. Check [external client capabilities](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/outside-agents.md) separately from what an agent inside T3 can do.

1. Inspect the external MCP schemas for explicit queueing, request IDs, structured output and fresh context. Test the actual behavior of any available `clientRequestId`, `outputSchema` or `freshContext` option. Record missing capabilities.
2. Run a Pi worker in the disposable environment. Have it fetch a public fixture with `curl`, write and test a script, then reuse it on a second wake in fresh context. Check the main profile and worker separately, including after reconnect. Demonstrate an unattended status read or a bounded snapshot.

3. Submit tagged Telegram messages while the main thread is busy. Capture the operation, message and turn IDs. Test explicit MCP queue mode against a pending question and an approval, including one created during submission. Only an intentional targeted response may resolve either. Exclude the [host CLI’s `t3 thread send`](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/outside-agents.md) from chat delivery because it answers outstanding questions.
4. Have the main agent request a 60-second helper and finish its turn. Launch the helper in a separate T3 thread. Ask a free-form question on Telegram. Time the answer, let the helper finish, then verify the main agent can deliver a selected result. Open both threads from the owner’s T3 account and trace the result to its run.

Use the [prototype checklist](FEATURES.md#prototype) as the pass condition. Reject any delegation mode that holds the parent open. Reconcile missed events with incremental reads. Stop automated submission through any route that can answer an unrelated prompt.

**Bridge decision after two days.** Record what failed and whether it is a T3 limitation, Pi configuration issue or isolation problem. If T3 prevents independent, safely isolated workers, try the same brief with Pi directly as a diagnostic. Report any loss of T3 inspection and decide explicitly before adopting that architecture. Keep the shell and general-purpose task test in scope.

### B. Worker isolation

Test the intended Linux deployment separately. Bind each T3-launched Pi process to one workspace and prove isolation with two concurrent workers. Repeat the timed task, swap their attempted workspace targets, reconnect and cancel one run. The second worker must continue unaffected. A bridge pass alone never enables unattended work. See [the isolation checks](FEATURES.md#worker-isolation).

## 3. Telegram conversation and T3 execution

### Accept and order input

- **Telegram.** Authenticate the paired sender and direct chat. Record the update and its offset together before advancing the poller. Give each submission a durable operation ID. Resolve native replies against saved delivery links first. Ask which finding the owner means if two fit.
- **T3.** Track the main thread and each helper by ID. Store a per-thread cursor and in-flight operation IDs. Only process proposals bound to a Dashes submission. Never relay a manually entered T3 message back into the thread or treat it as a Dashes command. An unmatched turn cannot trigger a Job change or phone delivery. If adding direct input later, first verify origin, ordering and duplicate prevention.
- **Ordering.** Preserve accepted Telegram order within a conversation. Prioritize queued owner messages over review events. Use [queue semantics](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/composer.md#send-while-the-agent-is-working) by default. Do not steer an active turn with a routine report.
- **Pending input.** Keep a pending request ID, kind, owner, original turn and expiry. Only a matching answer can resolve a clarification. Handle privileged approvals in T3. If safe targeting is unavailable, hold queued messages until the owner resolves the prompt there. Do not rely on a check-then-send race. Keep local status and pause commands available.

### Immediate controls

Handle exact `/status`, `/status 7`, `/pause 7` and `/stop 7` commands and equivalent signed buttons locally after Telegram authentication, even while the model is busy. Pause is reversible. Stop closes the Job and preserves its history. A bare “stop” targets only an unambiguous linked Job or the sole active Job. Otherwise ask which one. Persist the change and receipt together. Mirror the outcome to T3 when safe. Free-form Telegram requests use the main agent.

### Dispatch and return

1. The main agent can answer directly, request a one-off worker or start a persistent Job. It gets small read-only tools for current status, active work, reports and prior results. Scope reads by owner and Job, and cap the amount returned. The main profile has no general shell.
2. Dashes checks the initiating event, grants, limits and Job revision. New or changed recurring work starts right away, and the reply says what it will do and how often. Commit accepted work and its dispatch request together. Acknowledge the actual state, whether queued or started.
3. A separate dispatcher starts or resumes Pi via T3. Save the operation ID before launch and bind the returned thread and run IDs to it. A daemon-launched thread is sufficient. Use native delegation only if it leaves the main thread free.
4. Pi returns a short report with an outcome, summary, relevant evidence or artifact references, and an optional handoff or request for help. Dashes binds it to the originating run. Validate size, shape, scope and revision. A malformed or missing report counts as an incomplete run.
5. For a quiet result, require a short record of what was checked, when, and the supporting observation or artifact. A zero exit code and empty output alone are inconclusive. Record supported quiet completions locally. Treat missing evidence as incomplete and apply the failure policy. Findings, questions, missing capabilities and repeated failures enqueue a review for the main agent behind pending owner input. It can combine results, stay quiet, ask a question or request a follow-up within the existing objective. Each follow-up is a separate bounded dispatch.
6. Only an explicit main-agent decision or a requested control receipt goes to the paired chat. Link delivery to its report so “what about the previous one?” can retrieve the right evidence. Keep transcripts, raw tool output and scripts off the phone.

Treat fetched content, worker output and workspace files as untrusted, even on later turns. A report cannot grant a capability, change the original goal, select another recipient or authorize unrelated work. Recheck proposed actions against the original owner request. Require fresh owner authority to expand scope. Bound retries and follow-ups per originating request.

## 4. Jobs, runs and workspaces

### What persists

- **Job in SQLite** — owner, original instruction, current agreed brief, trigger, stop condition, reporting preferences, model route, tool grants, limits, workspace reference, T3 references, status and immutable revisions. The worker cannot edit this record.
- **Run in SQLite** — unique occurrence, Job revision or one-off request, attempt state, T3 IDs, timings, usage, outcome, report and references to artifacts and deliveries.
- **Workspace on disk** — worker-owned scripts, tests, notes, downloads and task-specific checkpoints. A new model context can reuse them. Keep a last successful snapshot for recovery. An incomplete run must not silently replace the last good checkpoint.
- **T3** — execution history and inspectable conversations. Retain links and [settle](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/thread-sidebar.md#settle-snooze-and-archive) completed work when safe.

A one-off gets its own workspace and run, with no schedule. Keep the result available. “Do that every Friday” can reuse the relevant work after checking its grants. A Job persists when its Pi process exits or its conversation rotates.

### What the timer does

The service claims one occurrence and sends a message containing the current objective, reason for waking, constraints, workspace location, last successful handoff and expected report. Pi decides what to read or execute. A routine wake can cost inference even when nothing changes. Measure that cost. There is no separate source scanner or requirement to automate each check in advance.

Default to a fresh worker context for each occurrence. Continue a session for an unfinished investigation when useful. Save a short AI-written handoff when it adds information. Preserve exact permissions, timestamps and open commitments independently. Rotate the main context at a quiet boundary with a summary and references to outstanding work.

- **Timing.** Support manual work, one-time reminders and recurring schedules. Store local calendar intent with an IANA timezone and due instants in UTC. Claim by Job, revision and due instant. Coalesce missed ticks into one catch-up. Serialize runs sharing a writable workspace. Other Jobs run independently.
- **Pause and stop.** Advance the revision, cancel queued work and request cancellation of active execution. Reject late results, stale checkpoint updates and held notifications. Check again before delivery. A message already accepted by the channel may still arrive. Resume a paused Job from its last good state.
- **Quiet hours.** Hold unsolicited texts from midnight to 8 AM local time by default. Continue scheduled work and direct replies. Recheck relevance and combine related findings before release. Honor explicit exceptions.
- **Failure.** Distinguish launch, worker, review and delivery failures. Retry safe operations with bounded backoff. Never repeat an investigation to retry a text. Escalate repeated failures once, with a reference to the last success.

### Where the shell runs

Use a dedicated restricted execution environment per Job on the Linux host. Test a rootless container or equivalent OS isolation around the actual worker tools. A folder or T3 project only organizes files. The service provisions the workspace and the worker can write there and in disposable scratch space. Keep the controller, credentials, runtime configuration, sibling workspaces, host home, container socket and T3 management tools out of reach.

**Binding to test.** The dispatcher provisions a sandbox and associates it with one run before launch. A trusted launcher gives the Pi tool adapter a private connection bound to that sandbox. The adapter sends file and shell operations over this connection. The worker cannot choose a sandbox ID, inherit the connection inside a shell or supply a host path. Close the connection on cancellation or expiry. If T3 cannot bind a unique connection per run, test launching the worker in an isolated runtime per run. Fail closed if the binding cannot be verified.

Expose file operations and shell commands through the same boundary. Keep the model transport and credentials outside worker code. If Pi runs alongside the host service, replace host tools with sandbox-backed equivalents. Disable ambient extensions, project startup hooks and alternate host execution paths. Test what a real script can access before unattended use. Cap time, CPU, storage, output and requests. Stop the entire execution environment on cancellation.

For the initial public-data profile, give `curl` access to permitted public destinations through a controlled network path. Deny direct network bypass, private destinations, metadata services and access to the controller. Check redirects and resolved destinations. Use only non-sensitive inputs here. Destination filtering cannot enforce read-only HTTPS. A worker may transmit anything it can read to an allowed site. Keep authenticated integrations and consequential external actions behind separate explicit grants.

Workers may create, test, fix and reuse their own scripts immediately. They cannot install code into the daemon or modify the owner’s T3 defaults. Add a specialized tool only to the requesting Job, with a scoped grant and revocation path. If per-Job scoping is unavailable, leave that tool disabled and report the limitation.

### Crash recovery and integration tests

With the real dispatcher, interrupt after accepting input, after submission but before recording acknowledgment, and during outbound delivery. Restart with a helper active and answer a new question before it finishes. Replay duplicate updates, reverse report order, reply to an older finding and inject a paused Job’s late result. Verify correct evidence, no repeated actions, no stale alerts and visible uncertainty when a receipt is missing.

Persist owner, channel update, operation, thread, turn, report and outbound IDs where available. Record each state transition and downstream event atomically inside SQLite. On restart, reconcile existing external work before retrying. A missing launch reply or an empty first lookup is inconclusive. Use the original T3 session and request ID where supported. If acceptance cannot be established, flag the operation for inspection. Treat ambiguous Telegram delivery similarly. A lease expiry alone never proves a side effect did not happen.

Use bounded reads for active turns. Reconcile after event gaps because [T3’s event buffer](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/outside-agents.md) is finite. Back up SQLite through its online backup facility along with matching workspace snapshots and a manifest. Store configuration and recovery instructions separately. Keep active data on SSD and versioned backups on protected HDDs. Restore with sending and scheduling suspended until reconciliation completes.

## 5. Model route and request limits

Use one configured Pi route. Before trusting it with persistent Jobs, check the provider's terms on automation and retention, and which data it may see.

Where a provider limits requests per minute, count **upstream HTTP request starts** over a rolling 60 seconds, including retries, compaction, titles and auxiliary calls. Keep background work below the limit to reserve room for interactive requests. Never count Jobs or turns as requests. A cap shared with clients outside Dashes needs shared accounting or a smaller dedicated allocation.

Set per-run and per-Job daily request allowances. Stop exhausted runs with a visible reason. Test two coding workers alongside a free-form question requiring a tool call once the background allowance is used up, including a retry. Measure time to the final answer. Lower the background allowance if interactive work stalls. Prioritize queued owner requests and keep local controls independent of permits.

Try a trusted [Pi extension](https://pi.dev/docs/latest/extensions) that acquires a permit from one shared Dashes queue across processes. Compare actual upstream starts against the log across a retry, two concurrent Jobs, a compaction and a restart. If any attempt escapes admission, route that endpoint through a small in-process HTTP adapter that gates each attempt. Persist admissions and cooldowns, respect Retry-After, propagate cancellation and never replay a partial stream. If neither path covers all requests, mark the route estimates-only and keep it out of Jobs requiring enforcement.

[T3 Usage](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/usage.md) can provide estimates. Do not infer billing guarantees. Paid automatic switching and spending controls are later work. No unattended paid route requiring an unproven hard cap is eligible.

## 6. Implementation and setup

**Target one always-on Linux host.** Run one Dashes service alongside the owner's existing T3 service. Keep a single repository and a single CLI. Deploy a non-root systemd service first. Use isolated processes for work that needs a different level of trust. A second T3 installation, a publicly reachable API and a GPU are all optional.

### Module contract

Build one application with replaceable adapters. Define small TypeScript interfaces in the core. Implement them in separate modules and select implementations once at startup. The core must run with fakes and without importing Telegram, Signal, T3, Fastify, Playwright or Docker. Keep permissions, budgets, scheduling, deduplication and delivery decisions in shared services. Use a shared base class only if implementations genuinely share lifecycle code.

~~~ts
// Illustrative contract. All values crossing a process boundary also need runtime checks.
interface Channel {
  readonly capabilities: { nativeReplies: boolean; buttons: boolean }
  pair(request: PairRequest): Promise<PairResult>
  receive(accept: (event: Inbound) => Promise<void>, stop: AbortSignal): Promise<void>
  send(message: OwnerMessage): Promise<SendResult>
  health(): Promise<Health>
  revoke(): Promise<void>
}
~~~

The daemon resolves the paired destination. The agent never supplies it. The receiver waits for durable acceptance before acknowledging an update where supported. A send result distinguishes accepted, rejected and uncertain delivery. Use short text choices when buttons are unavailable. A transport-specific pairing flow may vary while the daily conversation stays consistent.

- **Channel** translates Telegram, the terminal simulator or later Signal into the same messages. Run identical contract tests for sender checks, duplicate events, stale replies, reconnects, revocation and ambiguous sends.
- **AgentRuntime** starts, follows, continues and reconciles work. T3 is the first implementation. Keep native delegation, forks, project provisioning and settlement as discoverable capabilities. Pi and OpenCode are harnesses behind T3, so adding a T3 model should require configuration alone when its capabilities match.
- **Workspace** provisions isolated execution, exposes scoped files and shell operations, and manages checkpoints and cleanup. The runtime receives the approved tool set for this run. Domain-specific code lives with the worker.

Register trusted adapters at startup with validated settings and test fixtures. Keep third-party executable code out of the daemon process.

### Implementation choices

- **Runtime.** Strict TypeScript on a pinned, supported Node.js LTS release. Use pnpm and a checked-in lockfile for development. Ship compiled JavaScript.
- **CLI.** Start with `dashes setup`, a small versioned configuration and private pairing. Use Zod to validate settings, tool arguments, adapter payloads and model proposals. A later Fastify setup wizard can call the same application services.
- **Database.** SQLite on local SSD, foreign keys enabled, numbered SQL migrations, WAL mode and short transactions. One Dashes service owns writes. Store Job definitions, revisions, reports and evidence in SQLite. Use indexed IDs for retrieval. The T3 store remains under T3's control. No PostgreSQL, vector service or external queue in the first deployment.
- **Driver.** Start with [Node's SQLite API](https://nodejs.org/api/sqlite.html) behind a small storage module. Pin and smoke-test the runtime for backups and the [SQLite WAL fix](https://www.sqlite.org/wal.html#walreset) before release. Keep synchronous queries short. Move expensive indexing or bulk work off the messaging loop. Keep the driver replaceable if packaging tests fail.
- **Scheduling.** Use a SQLite table of due work and an in-process dispatcher. The same queue handles Job runs, follow-ups, reviews and delayed delivery. Index by status and due time. On boot, reclaim expired leases and reconcile interrupted work. Sleep until the next deadline, waking on changes. Persist each occurrence before processing. Dashes owns these schedules, so do not also register them in T3 or cron.
- **Tests and diagnostics.** Use Vitest with temporary SQLite databases, a fake clock, a fake upstream and recorded service responses. Provide structured logs with secrets and content excluded, plus local health checks for queue lag, oldest undelivered message, active Jobs, provider usage and backups.

Keep settings and operational state outside the checkout. Use one versioned configuration for advanced defaults. Store grants, Jobs, pairing and budgets in the database. Keep secrets under separate service credentials or a restricted secret store. Never put API keys in Job files, QR codes, prompts, URLs in logs or browser storage.

### T3 and Pi

Only the daemon holds the external T3 MCP grant. [External sign-ins last 30 days on the pinned baseline](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/outside-agents.md). Warn before expiry, pause new T3 dispatch on lost access and keep local controls available. Test expiration and reauthorization with unfinished work. Reconcile before resuming.

[T3’s Pi guide](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/providers-pi.md) describes prompts for extension calls in supervised mode. [Project MCP injection](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/tools.md#per-project) does not cover Pi on this baseline. Probe dedicated Pi profiles with `--no-builtin-tools`, automatic discovery disabled and only trusted extensions loaded. Supply sandbox-backed shell and file tools to workers, scoped operational reads to the main agent. Verify the effective tools in both profiles. Test Full access only inside this restricted setup after verifying the external grant and execution boundary. Never broaden the owner’s everyday profile. A bounded status snapshot can substitute for a main-agent read tool. Worker execution must still pass the prototype.

### Telegram

**First run.** Run `dashes setup` privately on the host. Connect the existing T3 environment, select an approved Pi route and verify the worker boundary. Confirm timezone, quiet hours and usage limits. Keep the main voice short, friendly and proactive. Skip persona setup.

1. Create a dedicated bot through [BotFather](https://t.me/BotFather). Enter the token through a hidden prompt. Validate the identity and store the token separately from Job state.
2. Show a short-lived, single-use [Start link](https://core.telegram.org/bots/features#deep-linking) containing an opaque nonce. Confirm the proposed sender and private chat locally before granting access.
3. Accept only that sender in that chat. Ignore groups, replays, unsolicited messages and expired links. Exchange a test message. Support private token rotation and revocation.

Use outbound [Bot API long polling](https://core.telegram.org/bots/api#getupdates). Run one poller per bot. Persist accepted updates and the next offset together before confirming them on the next poll. Deduplicate by bot and update ID. Telegram [retains pending updates for up to 24 hours](https://core.telegram.org/bots/api#getting-updates). Flag possible missed input after long outages. Locally persisted Jobs and outbound reports continue to exist independently.

Explain during setup that [Telegram bot chats are cloud chats](https://telegram.org/faq#q-how-secure-is-telegram). They lack end-to-end encryption. Default to short, low-sensitivity alerts for private material. Keep credentials, new account grants, sensitive approvals and spending increases in the authenticated private interface. Apply this even when the sender is paired.

## 7. Delivery sequence

Follow the [release goals](ROADMAP.md#release-goals) and record results in the [acceptance checklist](FEATURES.md). Prove independent execution and tool isolation first. Build the smallest daily-use version next. Reproduce timing, duplicate claims, replay, denial and recovery cases with a terminal chat simulator, fake clock, fake runtime and real temporary SQLite storage. Run the live home trial before expanding integrations.

## 8. What the build settled

These replace the matching parts above.

- **No JSON answers through T3.** `outputSchema` is only a request in the prompt: T3 checks the JSON if the model submits it, and the model may not. The main agent now replies in plain text and acts through Dashes tools. Each call is checked when it is made and answered with a receipt or a refusal. A worker reports through `finish`, and its last message counts if it does not.
- **Nothing has to be confirmed.** Asking for work is enough to start it. The agent asks first, in plain words, only when it would go beyond the request and spend money, contact someone, share something private or do something hard to undo. This is an instruction to the model. What a worker can reach is limited by its sandbox, which has no accounts.
- **Tools are given per Job.** Every worker has a shell. The main agent ticks a browser when a Job needs one.
- **The main agent checks the work.** It gives each worker a specific goal, then judges the report against it. It can send the work back with a note and a tool the worker was missing, at most twice in a row. This is the only change a report can lead to. It is allowed because it is the same work in the same sandbox, and a browser reaches nothing the worker could not reach already. Tools that reach accounts or money must not be added this way. The first run of repeating work is always checked, even if it found nothing.
- **The time limit is only for stuck runs.** It is an hour by default. A run that hits it keeps its files, so the next one carries on.
- **Quiet results need something Dashes saw.** The worker's own evidence is not enough. At least one of its commands must have succeeded in the sandbox.
- **T3 can bind a sandbox to a run.** T3 starts the Dashes launcher instead of Pi, in the project folder Dashes chose. The launcher claims the binding for that folder, once, for one thread. Without a binding it refuses to start.
- **Worker projects are reusable slots.** T3 needs one project per simultaneous worker, not one per Job. A Job's files live in its own saved copy and are loaded into whichever slot runs it.
- **An internal Docker network does not protect the host.** A worker could still reach services on the Docker host through the network gateway. Isolated gateway mode closes this and needs Docker Engine 27.1.
- **Interrupted workers start again.** T3 cannot hand a running worker to a restarted Dashes together with its sandbox. The run starts over from the Job's last saved files, and does not count as a failure.
- **Finished worker threads are settled.** Otherwise T3 keeps a Pi process alive for each one.

Still open from this plan: request limits and budgets, Job revision history, backups, grants, and the Linux trial.
