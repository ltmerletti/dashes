<img src="docs/assets/hero.svg" width="100%" alt="Dashes">

Dashes is a self-hosted assistant you text over Telegram or in a terminal. It gives tasks to [Pi](https://pi.dev) or [OpenCode](https://opencode.ai) agents in [T3 Code](https://github.com/pingdotgg/t3code) and texts you the results. You can open any agent's thread in T3 to see what it did.

<img src="docs/assets/chat.svg" width="100%" alt="A text conversation. You, 9:02: can you set up a watcher and lmk if you find a really good deal on a raspi? 4 or 5, either is fine Dashes, 9:02: Yeah, I&#x27;ll check Facebook, eBay and Craigslist every hour and text you when I find something. You, 9:20: also does the new t3 update break anything for me Dashes, 9:22: Doesn&#x27;t look like it. I read the release notes and it&#x27;s mostly bug fixes. Dashes, 10:03: First check is done. Dave posted this 20 minutes ago: Raspberry Pi 4, 4 GB, with case and charger $30, local pickup facebook.com/marketplace/item/7302... Dashes, 10:03: The other 4 GB ones I saw were $45 to $55, so this is a good price. You, 10:06: oh nice, just messaged them. keep looking in case it&#x27;s gone Dashes, 10:06: Will do.">

Each task goes to a separate agent, so you can keep texting while it works. A task can run once or repeat on a schedule. Repeating jobs keep their files between runs and only text you when they have something to report.

Dashes, T3 Code and the agents all run on a server that stays on, so jobs keep going when your laptop is closed. You text it from your phone and open T3 over [Tailscale](https://tailscale.com).

## Setup

Install Dashes on the server that runs T3 Code. You need Node 22.18, T3 Code 0.1.17, Docker 27.1, and Pi 1.10 or OpenCode 2.6.7, or newer. The tests pass on Linux, but the whole thing has only been run on macOS so far.

```sh
npx --yes pnpm@10.34.9 install --frozen-lockfile
npm run build
docker build -t dashes-worker:dev -f sandbox/worker.Dockerfile sandbox
docker build -t dashes-browser:dev -f sandbox/browser.Dockerfile sandbox
node dist/cli.js setup
```

Setup asks for T3's address. Give it the Tailscale one, like `https://server.your-tailnet.ts.net/mcp`. T3 has that address if you started it with `t3 serve --tailscale-serve`.

Then it prints a sign-in link. Open it on your laptop, choose **Full access** and approve. The browser ends on a page that won't load, because it's trying to reach Dashes on your laptop. Copy that page's address and paste it into setup. The sign-in lasts 30 days.

Setup also asks when news should wait until later, such as at night.

Last, add a Pi or OpenCode provider in T3's settings with the path that setup prints. For OpenCode, sign in once more with the command setup gives you, because Dashes keeps its sessions apart from yours. For Pi, also add the environment variable that setup prints and turn on **Usage access**, and T3's Usage page then shows what Dashes costs.

To chat in the terminal:

```sh
node dist/cli.js chat
```

To use Telegram, create a bot with @BotFather, then run these. `service install` keeps Dashes running in the background and starts it at boot. `health` checks on it.

```sh
node dist/cli.js pair
node dist/cli.js service install
node dist/cli.js health
```

`node dist/cli.js demo` runs a scripted example without T3 or Docker.

`node dist/cli.js backup [FOLDER]` saves the database, settings, Telegram pairing and Job files to `~/.local/state/dashes/backups` by default.
Tokens and sign-ins are never included. `node dist/cli.js restore BACKUP` puts one back while Dashes is stopped, and moves the old state to a dated folder.
Run `dashes login` and `dashes pair` again after a restore if sign-in or Telegram pairing is missing.
`dashes run` makes one backup a day and keeps the last 7 daily and 4 weekly ones.

## Commands

You can say all of this in your own words. "Make it every two hours" or "stop looking" works, and repeating jobs start as soon as you ask. If something fails, Dashes asks if you want it to try again and you can answer yes or no. If it wants to do something you didn't ask for that would cost money, contact someone or be hard to undo, it asks you first.

The commands are there for when you want an answer without waiting for the agent.

| Command | |
| :--- | :--- |
| `/status` | List jobs. `/status 3` shows job 3. |
| `/pause 3`, `/resume 3`, `/stop 3` | Control a job |
| `/retry`, `/skip` | Retry or drop something that got stuck |
| `/help` | List the commands |

Two tasks run at once and the rest wait in a queue. What you ask for goes before scheduled runs, and there is a third place for it when both are taken. A repeating job starts an agent every five minutes at most, and a quick check can run every minute. Results that come in during quiet hours, midnight to 8 AM unless you chose others, are sent when they end.

You can send photos over Telegram, and jobs can send photos back, such as a picture of a listing. Dashes can't read voice messages, videos or other files yet, and says so if you send one.

Quiet hours, the model and the time limit are set in `~/.local/state/dashes/config.json`.

## How it works

<img src="docs/assets/parts.svg" width="100%" alt="What runs where. You text Dashes from Telegram or a terminal. On your server, Dashes saves messages, runs the timers, sends the texts and starts containers. It passes your messages to the main agent, which runs in T3 Code and hands out the tasks. Each task goes to a worker, a separate agent in T3 Code that does that task and sends back a report. It runs each worker&#x27;s commands in a new Docker container, which can reach the public web on ports 80 and 443 through a filter.">

You text with the main agent. When you ask a question or give it a task, it starts a second agent, called a worker, to do it. The worker sends back a report when it's done, and the main agent reads it and texts you the answer. Ask something more about it and the question goes back to that worker's files and notes.

The main agent gives each worker one goal and the tools for it. Every worker has a shell, Python and Node, and some also get Chrome, for sites like Facebook Marketplace that need it. Every worker also sees what you wrote, word for word. If the report falls short of the goal, the main agent sends the work back with a note on what's missing.

If you want something watched or done regularly, it becomes a repeating job. Dashes keeps the schedule itself and starts a new worker each time the job is due, with the files and notes from the last run. No agent runs in between. That worker is in charge of the job. It decides what's worth telling the main agent, and when there is a lot to go through it splits the work between helpers, three at a time, and later ones get what earlier ones learned. If the server was off, the job runs once when Dashes is back.

When a script can tell whether something is new, the worker leaves one behind as a quick check. "Let me know when they add a new model" becomes a small script that compares the list with a saved one. Dashes runs it on the job's schedule in the job's container, without a model, and starts an agent only when it prints something. After three failures in a row an agent comes to repair it, and an agent still does the whole job once a day. `/status` shows how often it has checked.

You can ask what a job has got through and what it has cost.

Messages, jobs, schedules and reports are stored in SQLite, so everything picks up again after a crash or restart.

Pi or OpenCode runs on the server, but a worker's shell commands run in its container. The container has that job's files and access to the public web. It can't reach the server's files, your local network or other jobs. It can upload anything it has, so don't put passwords in a task.

There is no spending limit yet. That and other planned work is in the [roadmap](ROADMAP.md).

## Development

```sh
npm run check
npm test
```

[docs/testing.md](docs/testing.md) covers the Docker and Pi tests. The code starts at [src/coordinator.ts](src/coordinator.ts). There are more notes on [T3](docs/t3.md), [Telegram](docs/telegram.md) and [the sandbox](docs/workspace.md).
