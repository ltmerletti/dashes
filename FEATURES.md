# Dashes acceptance checklist

**Can the owner text an objective and leave Pi to figure out the work?** Use this checklist for the [engineering plan](PLAN.md) and [release goals](ROADMAP.md#release-goals). See [what has been tested](README.md#what-has-been-tested) for partial evidence. Leave a box open until the complete scenario passes.

## Prototype

Both parts must pass before unattended use.

### Bridge and conversation

- [ ] Pair a test Telegram chat with a main T3 thread. Tagged inputs arrive once and in order. Unrelated messages cannot answer pending questions or approvals, including during a race.
- [ ] Give Pi a plain-language brief. It fetches a public test file with `curl`, writes a script in its workspace, tests it and saves a checkpoint. Use a simple timer to send a second message. A fresh Pi context reuses the files and reports the change.
- [ ] During a 60-second worker run, answer a free-form Telegram question with the main model before the worker finishes. A local status receipt does not count. Deliver the selected result once afterward. Find both threads in the owner’s T3 account.
- [ ] Capture time to useful reply, actual requests per wake and any approval prompts. Choose a free-form response target for the configured route before the trial.

### Worker isolation

- [ ] Two simultaneous Pi processes use separate sandboxes. Attempt cross-Job access, reconnect and cancel one. Only the intended workspace changes and the other run continues.
- [ ] Inspect effective tools after launch and reconnect. The main agent can retrieve scoped status without a host shell. The worker has a functioning isolated shell and file tools. A script cannot reach test secrets, sibling workspaces, the host, internal services, model keys or management tools. Test redirects, alternate tools and cancellation.

## Private alpha

- [ ] Set up one owner, T3, Pi and Telegram from the CLI. After pairing, daily use works entirely in chat. No phone VPN, setup website or direct T3 input is needed.
- [ ] Complete a one-off task without creating a schedule. Turn it into recurring work by chat, preserving useful files and confirming the objective, cadence, grants and reporting rule.
- [ ] **Try five surprise tasks.** After the build, choose five varied objectives within existing grants and write down their success criteria before running any. Give Pi only ordinary tools and the request. Aim for at least four correct outputs without a Dashes patch, prewritten task script, special MCP or new adapter. Report all failures. If another model is approved and within budget, rerun failures for diagnosis without changing the original score.
- [ ] Run two different Jobs concurrently. Each has a separate workspace, schedule and history. Pi can fix a broken local script, test the fix and use it on a later wake. A failed attempt preserves the previous good state.
- [ ] Test a broken script that exits successfully with empty output. Record an incomplete run. A valid quiet result identifies what was checked, when and the observation supporting it.
- [ ] Confirm a quiet completion produces no text. Deliver a useful finding through the main agent. Ask about an earlier result while a new task runs. Pause, resume and stop by chat.
- [ ] A missing capability produces a scoped request. Hostile web text, saved files and reports cannot expand grants, create unrelated work, change the recipient or authorize an external action. Repeat on a later turn.

## v0.1 reliability

- [ ] Reject strangers, groups, expired pairing links and replays. Warn before T3 access expires. Reauthorize and reconcile interrupted work. Flag possible input gaps after Telegram’s retention window.
- [ ] Interrupt each handoff. Restart with a worker active. Recover confirmed work once, flag uncertain outcomes and correctly resolve replies to out-of-order reports. A failed delivery never restarts a worker.
- [ ] Prove the timer survives restart, duplicate claims, missed ticks and daylight saving changes. A slow run cannot overlap another writer in its workspace. An unrelated Job continues.
- [ ] Pause mid-run. Suppress stale reports, checkpoint writes and held texts. Local status and stop controls work during model outages. An ambiguous stop asks for a target.
- [ ] Rotate context with open commitments. Restore a backup with matching workspace files. Retrieve earlier results without replaying entire transcripts or sending historical notifications.
- [ ] Hold unsolicited messages during quiet hours, answer direct requests and honor explicit exceptions. Verify one-time follow-ups expire when their purpose ends.
- [ ] Check the model’s permitted use and data policy. Where the provider limits requests per minute, verify that no rolling minute exceeds the limit or the background share, including retries, auxiliary calls and restarts. Test chat alongside two active coding workers. Exhaust per-run and daily Job allowances independently. Disclose any estimate-only route.

### Seven-day home trial

Use at least two real objectives with different outputs. Include a task that creates something, such as a tested utility or a recurring research brief. Pick the objectives for their usefulness to the owner. Keep task-specific checks in trial notes or worker files.

- **Correctness.** Before the trial, replay known inputs and inspect the artifacts. Include unchanged, changed, malformed and unavailable inputs. Record missed findings and unnecessary alerts separately from live results.
- **Responsiveness.** Measure at least 20 free-form replies from local receipt to Telegram acceptance, including five during worker runs. Compare the 95th percentile with the prototype target. Report local command latency separately.
- **Reliability.** Account for every due run, including intentional skips and coalesced ticks. Require no unexplained losses, duplicate deliveries or unauthorized actions.
- **Usefulness.** Record corrections, interruptions, costs and time saved. Identify at least one Job worth keeping and why. Report insufficient evidence when a task had too little real activity to judge.
