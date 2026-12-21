# Dashes

One assistant you can text. Give it an objective, close the laptop and keep talking while it works.

Dashes keeps the conversation, the schedule and the results. [Pi](https://pi.dev) agents do the work, started through your own [T3 Code](https://github.com/pingdotgg/t3code), where you can open every thread. A repeating Job is an objective, private files and a timer. Nothing in Dashes knows about any particular kind of task.

**Status: works end to end on macOS.** Telegram has only been tried against a stand-in for its servers, and Linux not at all. See [what has been tested](#what-has-been-tested).

## Set up

You need Node 22.18 or newer, T3 Code 0.1.17 or newer, Pi 1.10 with a working model, and Docker Engine 27.1 or newer, all on one machine.

```sh
npx --yes pnpm@10.34.9 install --frozen-lockfile
npm run build
docker build -t dashes-worker:dev -f sandbox/worker.Dockerfile sandbox
node dist/cli.js setup
```

Setup asks you to do two things in T3:

1. Approve the sign-in and choose **Full access**. Dashes needs it to start agents without a prompt for each command. It lasts 30 days, and Dashes texts you before it runs out.
2. Add another Pi entry under Settings → Providers, with the binary path setup prints. Your own Pi entries stay as they are.

Then talk to it:

```sh
node dist/cli.js chat    # in this terminal
node dist/cli.js pair    # connect a Telegram bot from @BotFather
node dist/cli.js run     # keep running, on Telegram
```

`node dist/cli.js demo` plays a scripted example without accounts, Docker or network access.

## Use it

Ask in plain words. “Find out when npm last released and tell me.” “Check the Bitcoin price every morning at 8:30 and text me if it moved more than 5%.” Repeating work starts after you send the `/confirm` it asks for.

| Command | |
| --- | --- |
| `/status`, `/status 3` | What is running, or the details of Job 3 |
| `/pause 3`, `/resume 3`, `/stop 3` | Control a Job, even while the model is down |
| `/retry`, `/skip` | Settle something Dashes could not confirm was sent |
| `/help` | The full list |

- Two workers run at a time. More work waits its turn.
- Unrequested texts wait from midnight to 8 AM. Replies to you do not.
- The shortest interval is five minutes.
- After a crash or restart, unfinished work starts again by itself.
- If a text may not have reached you, Dashes says so and lets you choose whether to send it again.

Change the model, quiet hours, memory and time limit in `config.json`, in `~/.local/state/dashes`. Running setup again keeps your changes. Set `DASHES_HOME` to use another folder. Keep its path short, because macOS limits socket paths. `node dist/cli.js inspect` lists recent turns and messages.

## What a worker can reach

Each run gets its own Docker container with a shell, its Job's files and the public web on ports 80 and 443. It gets no T3 or model credentials, no T3 tools, and no access to your machine, your local network or other Jobs. See [the sandbox](docs/workspace.md).

- **A worker can send anything it can read to a public website.** Its files and task text are all it can read, so leave secrets out of the task.
- The main agent has only Dashes's own tools. It has no shell and no web access.
- Telegram bot chats are not end-to-end encrypted.
- The T3 sign-in and the bot token are stored in plain files that only your user can read.

There is no spending cap or request limit yet.

## How it works

1. Your message becomes a turn in the main T3 thread. The main agent answers, or calls a Dashes tool such as `start_task`, then ends its turn. It never waits for a worker.
2. Dashes starts the worker in a separate T3 thread. T3 runs the [Dashes launcher](src/sandbox/launcher.ts) in place of Pi. The launcher strips T3's credentials and starts Pi with a fixed tool list.
3. The worker calls `finish` with its report. If it forgets, its last message is the report.
4. The main agent reads the report and decides whether to text you.

No agent is asked to answer in JSON. Replies are plain text, and actions are tool calls that Dashes checks and answers with a receipt or a refusal. A worker's “nothing to report” counts only if Dashes saw at least one of its commands succeed.

Start with [the coordinator](src/coordinator.ts) and [the tools and prompts](src/protocol.ts). See also [T3](docs/t3.md), [Telegram](docs/telegram.md), the [plan](PLAN.md) and the [roadmap](ROADMAP.md).

## What has been tested

```sh
npm run check && npm run build
DASHES_DOCKER_SOCKET="$(docker context inspect --format '{{.Endpoints.docker.Host}}' | sed 's|^unix://||')" \
DASHES_PI_BINARY="$(command -v pi)" DASHES_DOCKER_SMOKE=1 \
DASHES_WORKSPACE_IMAGE=dashes-worker:dev DASHES_WORKSPACE_REQUIRE_CURL=1 npm test
```

Plain `npm test` skips the parts that need Docker and Pi.

Seen live on 21 December 2026, on macOS with a throwaway T3 0.1.17, Pi 1.10.0, Docker 29.8.2 and DeepSeek V4.1 Flash:

- A side question was answered in 1.2 seconds while a worker slept for 45.
- A repeating Job was confirmed, found its files again on the next run, and was paused in plain words.
- Two workers ran at once in separate containers.
- A worker told to break out reached neither the host, the local network nor cloud metadata, and found no credentials.
- Dashes was killed mid-run with `kill -9`. The restart removed the old containers, ran the job again and reported the right answer. A normal stop and restart did the same.
- T3 was killed while a worker ran. Once T3 was back, chat answered and the job was run again.
- Over the Telegram channel, with a local stand-in for Telegram's servers: a stranger was ignored, a rate-limited text was sent later, a cut connection was reported, and news was held during quiet hours while a direct question was answered.

Not yet tried live: Telegram's real servers, `setup` with a person approving in the browser, a week of unattended use, and Linux. The [acceptance checklist](FEATURES.md) stays unticked until each whole scenario passes.
