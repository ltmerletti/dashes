<img src="docs/assets/hero.svg" width="100%" alt="Dashes">

Dashes is a self-hosted assistant you text over Telegram or in a terminal. It gives tasks to [Pi](https://pi.dev) agents in [T3 Code](https://github.com/pingdotgg/t3code) and texts you the results. You can open any agent's thread in T3 to see what it did.

<img src="docs/assets/chat.svg" width="100%" alt="A text conversation. You, 9:02: can you set up a watcher and lmk if you find a really good deal on a raspi? 4 or 5, either is fine Dashes, 9:02: Yeah, I&#x27;ll check Facebook, eBay and Craigslist every hour and text you when I find something. You, 9:20: also does the new t3 update break anything for me Dashes, 9:22: Doesn&#x27;t look like it. I read the release notes and it&#x27;s mostly bug fixes. Dashes, 10:03: First check is done. Dave posted this 20 minutes ago: Raspberry Pi 4, 4 GB, with case and charger $30, local pickup facebook.com/marketplace/item/7302... Dashes, 10:03: The other 4 GB ones I saw were $45 to $55, so this is a good price. You, 10:06: oh nice, just messaged them. keep looking in case it&#x27;s gone Dashes, 10:06: Will do.">

Each task goes to a separate agent, so you can keep texting while it works. A task can run once or repeat on a schedule. Repeating jobs keep their files between runs and only text you when they have something to report.

## Setup

You need Node 22.18, T3 Code 0.1.17, Pi 1.10 and Docker 27.1, or newer. So far it has only been run on macOS.

```sh
npx --yes pnpm@10.34.9 install --frozen-lockfile
npm run build
docker build -t dashes-worker:dev -f sandbox/worker.Dockerfile sandbox
node dist/cli.js setup
```

Setup prints a sign-in link. Open it, choose **Full access** and approve. Then add a Pi provider in T3's settings with the path that setup prints. The sign-in lasts 30 days.

To chat in the terminal:

```sh
node dist/cli.js chat
```

To use Telegram, create a bot with @BotFather, then:

```sh
node dist/cli.js pair
node dist/cli.js run
```

`node dist/cli.js demo` runs a scripted example without T3 or Docker.

## Commands

| Command | |
| :--- | :--- |
| `/status` | List jobs. `/status 3` shows job 3. |
| `/confirm 3` | Start a repeating job, or accept a change to it |
| `/pause 3`, `/resume 3`, `/stop 3` | Control a job |
| `/retry`, `/skip` | Retry or drop something that got stuck |
| `/help` | List the commands |

Two tasks run at once and the rest wait in a queue. Repeating jobs can run every five minutes at most. Results that come in between midnight and 8 AM are sent at 8.

Quiet hours, the model and the time limit are set in `~/.local/state/dashes/config.json`.

## How it works

<img src="docs/assets/parts.svg" width="100%" alt="What runs where. You text Dashes from Telegram or a terminal. On your computer, Dashes saves messages, runs the timers, sends the texts and starts containers. It passes your messages to the main agent, which runs in T3 Code and hands out the tasks. Each task goes to a worker, a separate agent in T3 Code that does that task and sends back a report. It runs each worker&#x27;s commands in a new Docker container, which can reach the public web on ports 80 and 443 through a filter.">

You text with the main agent. When you give it a task, it starts a second agent, called a worker, to do it. The worker sends back a report when it's done, and the main agent reads it and decides whether to text you.

Repeating jobs work the same way, but on a timer. Dashes keeps the schedule itself and starts a new worker each time a job is due, with the files and notes from the last run. No agent runs in between. If your computer was off, the job runs once when Dashes is back.

Messages, jobs, schedules and reports are stored in SQLite, so everything picks up again after a crash or restart.

Pi runs on your computer, but a worker's shell commands run in its container. The container has that job's files and access to the public web. It can't reach your files, your local network or other jobs. It can upload anything it has, so don't put passwords in a task.

There is no spending limit yet. That and other planned work is in the [roadmap](ROADMAP.md).

## Development

```sh
npm run check
npm test
```

[docs/testing.md](docs/testing.md) covers the Docker and Pi tests. The code starts at [src/coordinator.ts](src/coordinator.ts). There are more notes on [T3](docs/t3.md), [Telegram](docs/telegram.md) and [the sandbox](docs/workspace.md).
