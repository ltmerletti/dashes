# Dashes roadmap

## Release goals

**General-purpose work starts in the prototype.** Every milestone uses the same arrangement. The owner gives an objective, Dashes dispatches Pi, and the worker chooses how to do the work. The [plan](PLAN.md) explains the architecture. The [checklist](FEATURES.md) defines the actual tests.

- **Prototype — Can Pi work independently while I keep texting?** Pass the [prototype checks](FEATURES.md#prototype), including a real shell, a script reused on a second timer message, responsive conversation and T3 inspection.
- **Private alpha — Can I give it work the developer never anticipated?** Complete the [alpha checks](FEATURES.md#private-alpha) with a one-off and two different Jobs. Score five unplanned objectives chosen after the build. No Dashes changes for that task.
- **v0.1 — Can I leave it running?** Pass the [recovery checks](FEATURES.md#v01-reliability) and [seven-day trial](FEATURES.md#seven-day-home-trial). Show reliable scheduling, useful outputs, responsive chat and controlled costs.
- **v0.2 — Can someone else run it?** Trial a clean install on a second person’s Linux host with a model route available to them. Provide a short setup flow, budget configuration, diagnostics, an update path and a restore guide. Observe where they need help and fix the largest obstacles.
- **v1.0 — Can that person operate it independently?** A new owner sets up from the guide, creates two unrelated Jobs by chat, runs them for a week within budget, then updates and restores without developer intervention or duplicate alerts.

These are proposed milestones. Add capabilities according to real requests that Pi could not complete with its existing tools. Keep domain logic in Job workspaces.

### Capability decisions

- **Specialized tools.** Try ordinary tools first. If a task genuinely needs an MCP server, test that only its Job receives it, that it can be revoked, and that the owner’s other T3 projects remain unchanged. A shopping task is a useful candidate.
- **Private accounts.** Start with a scoped read-only operation when a real task needs one. Test revocation during queued work. Explicitly approve what account content can reach the model, T3 history and the messaging channel.
- **Maintenance.** Pi already writes and fixes scripts. Add automated diagnosis across runs when failures justify it. Test rollback and require owner agreement before changing the objective.
- **Messaging and setup.** Pilot Signal independently after Telegram. Use installation feedback to shape a three-step private wizard for T3, model selection and messaging. Keep Advanced optional, with a local CLI path. No public dashboard is required.

## Jobs and autonomy

### Example of a Job that might benefit from a specialized tool

> **You** — Find me a used ThinkPad T14 under $350 shipped. Stick to eBay, skip parts machines, and keep looking until I buy one.
>
> **Dashes** — I’ll check eBay hourly and flag new matches or price drops. I’ll include current listings in the first check.
>
> **Dashes, next morning** — Found a Gen 3 for $319 shipped. The seller lists 16 GB of RAM but gives no battery health figure. [Listing]
>
> **You** — Is that better than the one yesterday?
>
> **Dashes** — Yesterday’s was $24 cheaper with 8 GB of RAM. I’d ask about the battery before deciding.
>
> **You** — I bought one locally.
>
> **Dashes** — I stopped the ThinkPad search. Should I stop the separate dock search too?

This is a candidate for a Job-scoped tool if ordinary access is insufficient. Check [eBay production access](https://developer.ebay.com/api-docs/buy/static/buy-requirements.html) before promising it. The purchase satisfies the original stop condition. Ask before ending a related Job or switching marketplaces.

### An agent in charge of each repeating Job

Today one main agent sets up every Job, reviews its reports and talks to the owner, and each run is a new worker. A repeating Job could instead have its own lead agent that remembers the Job, splits a run between workers, checks their work and improves its scripts. The main agent would only hear what might be worth a text.

- **For:** it knows the Job's history, one Job's details stay out of the chat, and slow runs can be split up.
- **Against:** another agent reads every run, and its thread grows, so it needs summaries. A simple check gains nothing.
- **Decide with:** tokens and minutes per run, repeated mistakes between runs, and reports the main agent misjudged. Try it on one complex Job against the current setup. A Job that stays simple should keep one worker.

### Future context and memory options

Test [forking a T3 thread](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/composer.md) when a temporary investigation needs the prior conversation and is allowed to see it. Consider a script-only shortcut if measured wake costs justify it. Keep the [current Job lifecycle](PLAN.md#4-jobs-runs-and-workspaces) as the baseline.

| Memory | Example | Rules |
| --- | --- | --- |
| Personal | Existing hardware or preferred shipping region | Learn ordinary facts automatically with provenance. Owner can inspect, correct and forget. Share only relevant facts with eligible Jobs |
| Job | Price history, rejected matches, last successful scan | Private to the Job. Preserve source evidence separately from generated notes |
| Operational | A tested parser or a browser procedure | Promote a reviewed, sanitized version for reuse. Each Job still needs its own grants |

**Forgetting and retention.** Keep text history, scripts, instructions and decisions indefinitely by default. Expire caches, temporary downloads and recordings separately. Show disk use before proposing cleanup. Forgetting a fact removes active memory, invalidates derived summaries and search entries, blocks re-import from old sources, and rotates affected live contexts. Expose broader transcript deletion separately and report what remains in T3, messages, external providers and backups. Reapply deletion records before restored history becomes searchable.

### Future triggers and follow-ups

Add external event triggers when a real Job needs them. A failure, budget warning, conditional reminder or overlap check can use the same review queue with different instructions. Combine related reviews. Skip empty reviews. For “in two weeks reconsider whether I still want a NAS,” recheck relevance before texting. A changed objective cancels the follow-up.

### Private integrations

**Connect once, grant selectively.** Prefer OAuth or private owner sign-in. The broker holds raw credentials and exposes only allowed actions. Give an integration its own narrowly scoped identity where possible. Permission requests show the Job, purpose, scope, duration and revocation control. A helper may discover a new MCP and test it without secrets. Require review before running unfamiliar third-party code with real account access. Revocation cancels outstanding grants and prevents retries. Output redaction is a backup. A password hash cannot identify a plaintext password in arbitrary output, and filtering passwords misses session cookies. The agent can see authorized content, which must also meet the selected model’s data policy.

**Browser policy.** Assign an isolated profile per Job that needs a browser. Support headless checks and a visible Linux browser on demand. Prefer a named, purpose-specific grant such as “Marketplace search” over the owner's everyday profile. Require explicit access per Job. Serialize use of a shared profile and revoke it independently.

[T3’s browser](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/browser.md) offers remote headless tabs, separate profiles and user takeover. Verify whether agents can select other profiles or observe private input. For signed-in work use a separate browser service with exclusive human takeover, suspended capture and automation during login, and narrow post-login operations. Keep raw [Playwright authentication state](https://playwright.dev/docs/auth), profile folders, arbitrary browser code and debugging endpoints inaccessible to Job code. [Persistent profiles](https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context) need exclusive use. If session isolation or limits on account actions cannot be enforced, use a scoped API or hand control to the owner. Interactive challenges go to the owner.

### Additional providers and budgets

Setup records provider, endpoint, approved data classes, capability, price, request limits, and optional owner-defined equivalence groups. The main agent selects among eligible models. A user-specified model stays pinned. Equivalence permits substitution only when the owner enables it and the destination satisfies all data and capability restrictions. Apply this rule to reports, handoffs and main-agent context too. Never send private history to a public-only model.

- **Defaults.** Keep automatic model switching off. Require explicit authorization for paid routes.
- **Accounting.** Show spend, requests, tokens when available, and remaining limits by Job, provider and owner. Reconcile estimates with receipts. Reserve a conservative upper bound atomically before admission, release unused funds after settlement and account for uncertain in-flight requests across restarts. Skip unattended paid routes where a required hard cap cannot be enforced. Use a dedicated upstream key and provider limit as a second control.
- **Example.** At $4 of a $5 monthly cap, send one event to the main agent. It can identify expensive checks and propose changes. At the ceiling, hold paid work and keep eligible free work and local controls available. Never raise the cap or retire a Job automatically. Distinguish fixed-price, free and unmetered local use.
- **Routing.** [OpenRouter's key settings](https://openrouter.ai/docs/api/api-reference/api-keys/create-keys) include limits and monthly resets. Its [provider routing](https://openrouter.ai/docs/guides/routing/provider-selection) allows fallbacks by default. Restrict the actual upstream providers and fallback behavior independently of the model name.
- **Failure handling.** Persist request starts and cooldowns. Respect Retry-After, stream without buffering entire answers and avoid replaying partial responses. Keep request counts and latency separate from prompt content. Compare upstream counts with local admissions before claiming full coverage.

## Optional integrations

### Signal after Telegram

Use a separate Dashes identity. Never link the owner's personal account or use Note to Self. A dedicated account provides an independent encrypted conversation without access to unrelated messages. [Signal's Android beta](https://support.signal.org/hc/en-us/articles/11197884108826-Phone-Numberless-Registration-for-Android-beta) offers a one-time paid registration without another phone number. Show the actual Play price during registration. No purchase is needed for Telegram.

Treat Signal as a pilot until [Signal’s terms on automation](https://signal.org/legal/) and [unofficial signal-cli](https://github.com/AsamK/signal-cli) support have been checked for the intended use. Test a separate account from creation through server handoff without disrupting the owner's app. Verify two-way delivery, independent notifications, upgrades, revocation, account recovery and restart. Isolate its local API and credentials. Keep it out of the default installer until those tests pass. Never switch to Telegram automatically if Signal fails.

**Native texting.** No SMS bridge in the release plan. [Linq’s Hobby plan](https://linqapp.com/pricing) restricts outbound usage. Delayed proactive delivery remains unverified. Its [standard retention](https://help.linqapp.com/api-v3-faqs) is a different privacy tradeoff from Signal. Avoid adding a third adapter unless both issues are resolved.

### Packaging, harnesses and inference

**Docker deployment.** Worker isolation starts in the prototype. Packaging the entire service with Compose can follow the host install. Try an unprivileged Dashes container with persistent storage and an authenticated private route to an existing T3 server. Keep Playwright and untrusted execution separate. [Docker isolates a process's network and filesystem](https://docs.docker.com/engine/containers/run/), so validate host reachability, mounted path mapping, file ownership, credential persistence, browser takeover and upgrades. Containerizing Dashes alone leaves T3-launched tools on the T3 host. A worker needs its own isolation at the actual execution point. Avoid mounting a Docker control socket or the owner's home into Dashes. Keep managed T3 optional. MCP supplies a communication protocol across deployments.

**Reusable Pi patterns.** A dedicated worker profile can load small TypeScript extensions, start local inference on demand, release it after idle, cap large outputs, save full results in Job-owned storage and omit unused tools. Keep overflow private to its Job. Keep delegation requests in the main profile. A Linux deployment must not depend on inference running on another machine.

**OpenCode 2** is the comparison route for project MCP tools, custom endpoints and compaction. Test [T3-managed OpenCode](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/providers-opencode.md) with the [same endpoint](https://opencode.ai/docs/providers/) and a fresh project. Compare idle prompts, visible tools, context size, request counts, restart recovery and isolation. If Pi needs more glue to support the main agent, use OpenCode for that role and keep Pi workers optional.

**Antigravity** uses the configured [T3 Antigravity instance](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/providers-antigravity.md). Select an advertised Gemini model when requested and eligible. Preserve the instance's existing sign-in and quotas. Do not silently substitute a direct Gemini API key or a different model.

**Local inference** uses one compatible endpoint shape for [llama.cpp](https://github.com/ggml-org/llama.cpp/tree/master/tools/server), [LM Studio](https://lmstudio.ai/docs/developer/openai-compat) and [Strata](https://github.com/Niko1221/Strata). Test streaming, tools, cancellation and usage for the actual model and server. Keep optional start, idle and unload hooks separate from endpoint configuration.

For later provider integrations, consider publishing an authenticated [quota source for T3](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/usage.md#connect-an-http-quota-source). For contributors, ship example adapters, fixtures and contract tests. Keep the mock path usable without credentials.
