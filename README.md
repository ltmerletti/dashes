<img src="docs/assets/hero.svg" width="100%" alt="Dashes">

Dashes is a self-hosted assistant you text over Telegram or in a terminal. It gives tasks to [Pi](https://pi.dev) or [OpenCode](https://opencode.ai) agents in [T3 Code](https://github.com/pingdotgg/t3code) and texts you the results. You can open any agent's thread in T3 to see what it did.

<img src="docs/assets/chat.svg" width="100%" alt="A text conversation. You, 9:02: can you set up a watcher and lmk if you find a really good deal on a raspi? 4 or 5, either is fine Dashes, 9:02: Yeah, I&#x27;ll check Facebook, eBay and Craigslist every hour and text you when I find something. You, 9:20: also does the new t3 update break anything for me Dashes, 9:22: Doesn&#x27;t look like it. I read the release notes and it&#x27;s mostly bug fixes. Dashes, 10:03: First check is done. Dave posted this 20 minutes ago: Raspberry Pi 4, 4 GB, with case and charger $30, local pickup facebook.com/marketplace/item/7302... Dashes, 10:03: The other 4 GB ones I saw were $45 to $55, so this is a good price. You, 10:06: oh nice, just messaged them. keep looking in case it&#x27;s gone Dashes, 10:06: Will do.">

Each task goes to a separate agent, so you can keep texting while it works. A task can run once or repeat on a schedule. Repeating jobs keep their files between runs and only text you when they have something to report.

Dashes, T3 Code and the agents all run on a server that stays on, so jobs keep going when your laptop is closed. You text it from your phone and open T3 over [Tailscale](https://tailscale.com).

## Setup

Install Dashes on the server that runs T3 Code. You need Node 22.18, T3 Code 0.1.17, Docker 27.1, and Pi 1.10 or OpenCode 2.6.7, or newer. It runs on Linux and macOS.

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

To use Telegram, open a chat with @BotFather there, send `/newbot` and pick a name. `pair` asks for the token you get and connects the bot to you. `service install` then keeps Dashes running in the background and starts it with the computer.

```sh
node dist/cli.js pair
node dist/cli.js service install
```

`node dist/cli.js demo` runs a scripted example without T3 or Docker.

These are for looking after it on the server:

| Command | |
| :--- | :--- |
| `health` | Check that Dashes, Docker, T3 and disk space are fine |
| `update` | Get the newest version and restart. If it doesn't build, the old one stays. |
| `service status`, `service remove` | See or remove the background service |
| `backup [FOLDER]` | Save the database, settings, pairing and job files. Passwords and tokens are left out, but job files can hold the session of a site a job signed in to, so keep backups private. |
| `restore BACKUP` | Put a backup back while Dashes is stopped. What it replaces is moved to a dated folder. |

Dashes also makes a backup every day in `~/.local/state/dashes/backups` and keeps the last 7 days and 4 weeks.

## Commands

You can say all of this in your own words. "Make it every two hours" or "stop looking" works, and repeating jobs start as soon as you ask. If something fails, Dashes asks if you want it to try again and you can answer yes or no. If it wants to do something you didn't ask for that would cost money, contact someone or be hard to undo, it asks you first.

To ask about an older message on Telegram, reply to it.

The commands are there for when you want an answer without waiting for the agent.

| Command | |
| :--- | :--- |
| `/status` | List jobs and what today has cost. `/status 3` shows job 3. |
| `/pause 3`, `/resume 3`, `/stop 3` | Control a job |
| `/retry`, `/skip` | Retry or drop something that got stuck |
| `/help` | List the commands |

Two tasks run at once and the rest wait in a queue. What you ask for goes before scheduled runs, and there is a third place for it when both are taken. A repeating job starts an agent every five minutes at most, and a quick check can run every minute. Results that come in during quiet hours, midnight to 8 AM unless you chose others, are sent when they end.

You can send photos over Telegram, and jobs can send back photos and files up to 10 MB, such as a picture of a listing or a PDF you asked for. Dashes can't read voice messages, videos or other files yet, and says so if you send one.

A reminder can repeat until you answer: "remind me to take the bread out at 10, and again every 5 minutes until I reply". Anything you text counts as an answer.

Tell it something about yourself that stays true, such as an allergy, where you live or how you like your reports, and it takes that into account from then on. You can ask what it knows about you, correct it, or tell it to forget something.

After 40 turns the main agent writes itself a short summary and starts a new T3 thread with that, the last 8 messages and the list of jobs. It can still search everything you two have texted, which Dashes keeps in its own database.

Quiet hours, the model, the time limit and the spending and request limits are set in `~/.local/state/dashes/config.json`.

## Email, calendars and other accounts

Ask for what you want, and connect the account when it comes up:

> **You:** can you read my gmail and tell me when the makerspace opens?
> **Dashes:** Sure, you can sign in with the link that follows.
> **You:** *tap the link, sign in, allow it*
> **Dashes:** Your makerspace opens Saturday February 6, 11 AM to 3 PM.

Dashes uses the official server that the company runs for this, over a standard called MCP. You sign in on the company's own page, so Dashes never has your password. These are ready to connect: Gmail, Google Calendar, Drive and Contacts, Fastmail, Notion, Linear, Todoist, TickTick, monday, ClickUp, Dropbox, Airtable, Stripe, Sentry and Vercel. For anything else, Dashes looks in the public MCP registry for a server on the company's own domain. Nothing is ever downloaded or run on your server for this.

Google first wants you to make an ID for Dashes. Dashes texts you the steps, and you send back the ID and its secret once.

After you sign in, the company sends your phone back to your server, which needs an https address for that. With Tailscale, turn on HTTPS certificates in its [DNS settings](https://login.tailscale.com/admin/dns), and run this once on the server:

```sh
tailscale serve --bg --https=443 --set-path=/dashes http://127.0.0.1:3774
```

Only your own devices can open it. Without it you still get a link, but the last page doesn't load, and you send its address to Dashes instead.

### Sending and changing things

Where the sign-in offers the choice, as with Google, Dashes starts out only reading. Ask for more and it sends you a link to allow that:

> **You:** reply to bea that tuesday works
> **Dashes:** I can only read your Gmail so far. Sign in once more with the link that follows, and allow sending.
> **You:** *sign in*
> **Dashes:** reply in gmail
> body: Hi Bea, Tuesday at 3 works for me. See you then!
>
> OK to do this?
> **You:** yes
> **Dashes:** Sent.

An agent can only prepare a message, an event or a deletion. Dashes itself shows you every word of it, and makes that exact call once you have said yes. If you want something changed, say so and you get a new version to look at.

A repeating job can do it without asking each time if you told it to: "whenever I get marketing emails, reply unsubscribe unless they look like scams". That is limited to 20 a day, and `/status 3` shows what job 3 did.

Google also asks a question of its own before most changes. Dashes passes it on, and you can choose to always allow it.

"Disconnect my gmail" removes the sign-in, stops the jobs that use it, and deletes what they saved from it.

### More about connections

When an account is used for the first time, an agent also writes a small script for it that finds the answer to most questions in one step. It takes a few minutes, next to the other work. Later jobs start with that script.

You can also do this on the server:

```sh
node dist/cli.js connections                 # list what is connected, and what you can add
node dist/cli.js connections add gmail       # or: add NAME URL, for any MCP server. --change lets it send and change things
node dist/cli.js connections remove gmail
```

A job that reads an account has no access to the web, so an email that tries to talk it into sending your data somewhere gets nowhere. The exception is a job that needs both, which you'd have to ask for. What a job reads does go to the model you use. [More on how this works](docs/workspace.md#connections).

## Logins

For a site that has no connection, a job can sign in with your username and password.

Save the login once on the server, and jobs you ask for something that needs it can use it:

```sh
node dist/cli.js logins add example.com
node dist/cli.js logins                    # list the sites
node dist/cli.js logins remove example.com
```

You can also text it, like "my login for example.com is ...". Dashes then removes the password from its own records and deletes the Telegram message, but it has also been through Telegram, T3 and the model you use.

Dashes fills the password in itself, only on that site, and the worker isn't given it. The worker does get to use the account once it's signed in, so save only logins you're fine with it using. If the site asks for a code, Dashes texts you and you can text it back. A job signs in to a site once an hour at most, unless you ask for more. [What a worker could still do](docs/workspace.md#signing-in) is in the notes on the sandbox.

## How it works

<img src="docs/assets/parts.svg" width="100%" alt="What runs where. You text Dashes from Telegram or a terminal. On your server, Dashes saves messages, runs the timers, sends the texts and starts containers. It passes your messages to the main agent, which runs in T3 Code and hands out the tasks. Each task goes to a worker, a separate agent in T3 Code that does that task and sends back a report. It runs each worker&#x27;s commands in a new Docker container, which can reach the public web on ports 80 and 443 through a filter.">

You text with the main agent. When you ask a question or give it a task, it starts a second agent, called a worker, to do it. The worker sends back a report when it's done, and the main agent reads it and texts you the answer. Ask something more about it and the question goes back to that worker's files and notes.

The main agent gives each worker one goal and the tools for it. Every worker has a shell, Python and Node, and some also get Chrome, for sites like Facebook Marketplace that need it. On OpenCode, workers that may use the web also have its web search. It needs no key, and sends the search words to a service such as Exa or Parallel. Every worker also sees what you wrote, word for word. If the report falls short of the goal, the main agent sends the work back with a note on what's missing.

If you want something watched or done regularly, it becomes a repeating job. Dashes keeps the schedule itself and starts a new worker each time the job is due, with the files and notes from the last run. No agent runs in between. That worker is in charge of the job. It decides what's worth telling the main agent, and when there is a lot to go through it splits the work between helpers, three at a time, and later ones get what earlier ones learned. If the server was off, the job runs once when Dashes is back.

When a script can see whether something is new, the worker can leave one behind as a quick check. "Let me know when they add a new model" becomes a small script that compares the list with a saved one. Dashes runs it on the job's schedule in the job's container, without a model, and starts an agent when it prints something. The script only notices what's new, and an agent still judges it. A new check first has to come through three full agent runs without missing anything, and an agent still does the whole job once a day. If it misses something it has to be fixed or removed, and after three failures in a row an agent comes to repair it. `/status` shows how often it has checked.

You can ask what a job has got through and what it has cost.

Messages, jobs, schedules and reports are stored in SQLite, so everything picks up again after a crash or restart.

Pi or OpenCode runs on the server, but a worker's shell commands run in its container. The container has that job's files and access to the public web. It can't reach the server's files, your local network or other jobs. It can upload anything it has, so don't put passwords in a task. Save them as logins instead.

You can set a limit in dollars a day, for everything and for any one job. Setup asks for both. At a limit, scheduled jobs wait until midnight and Dashes tells you which ones. Chat and anything you ask for right then still run, so the limit can be passed a little. Tell Dashes to change a limit whenever you like. On a subscription, the amounts are what it would have cost at list price. If nobody knows a model's price, it doesn't count towards a limit.

If your model provider allows only so many requests, setup asks for that too, and Dashes keeps every agent within it. See [docs/t3.md](docs/t3.md#request-limits).

Other planned work is in the [roadmap](ROADMAP.md).

## Development

```sh
npm run check
npm test
npm run trial -- --opencode PATH --model ID    # fixed conversations with a real model
```

[docs/testing.md](docs/testing.md) covers the trial and the Docker and Pi tests. The code starts at [src/coordinator.ts](src/coordinator.ts). There are more notes on [T3](docs/t3.md), [Telegram](docs/telegram.md) and [the sandbox](docs/workspace.md).
