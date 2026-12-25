# Worker workspace

`DockerWorkspace.open(jobId, signal)` provisions a separate Linux container for one run. The controller supplies an approved Job ID and a trusted local image. The returned run exposes shell and workspace file operations. The Docker CLI uses an explicit local Unix socket and an isolated client configuration, and the workspace adapter fails if the engine or image is unavailable.

## Build the worker image

`sandbox/worker.Dockerfile` builds `dashes-worker:dev` on top of pinned `python:3.13.16-alpine3.24` with pinned Alpine packages (`bash`, `ca-certificates`, `coreutils`, `curl`, `diffutils`, `findutils`, `gawk`, `git`, `grep`, `gzip`, `jq`, `less`, `nodejs` 24 LTS, `npm`, `patch`, `procps-ng`, `sed`, `tar`, `unzip`), non-root user `1000:1000`, `/usr/local/bin/python3`, `/bin/sleep`, and no declared volumes.

```sh
docker build --label dashes.workspace=true -t dashes-worker:dev -f sandbox/worker.Dockerfile sandbox
```

It also has `mcp`, a small command for using MCP servers from the shell, so their tool descriptions stay out of the prompt until an agent wants them:

```sh
mcp search github                          # find servers in the public registry
mcp https://mcp.deepwiki.com/mcp           # list a server's tools
mcp "npx -y PACKAGE" TOOL '{"a": 1}'       # call a tool
```

Servers that need a sign-in or key do not work yet. Packages fetched by `npx` are kept with the Job's files.

## The browser image

`sandbox/browser.Dockerfile` has the same tools on Debian, plus Google Chrome, `patchright-core` and the `browse` command. It has `mcp` too.

```sh
docker build --label dashes.workspace=true -t dashes-browser:dev -f sandbox/browser.Dockerfile sandbox
```

Only Jobs with the browser tool use this image. The tool is stored on the Job and the files are the same ones, so a Job can gain or lose the browser between runs. `browse URL...` opens up to 8 pages at once and prints their text and links. It exits 1 if none of them loaded. Scripts can `require('browser')` for a Playwright page.

`browse` also:

- opens pages of one site one after another with pauses, and goes to a site's front page first when it is new to it
- waits up to 25 seconds for checks that a site runs on its visitors. It does not tick their box or solve picture puzzles or codes
- leaves a part of a site alone for half an hour once it refuses, unless told `--anyway`. A site that says AI agents may not use it is left alone for 30 days, also with `--anyway`
- saves a screenshot and the largest photos as JPEG files with `--pictures FOLDER`

`sandbox/browser/open.js` is the only file that knows the browser and the driver. [Patchright](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright) is Playwright changed so that pages cannot tell they are being driven. To use another driver with Playwright's interface, change that file and the line in `sandbox/browser/package.json`.

It is real Chrome in an ordinary window on a virtual screen, with the owner's timezone and without the switches that Playwright adds for testing. Its user agent, brands, screen and graphics are its own, so they agree with each other. The profile, with its cookies, is kept in the Job's files. It is not signed in anywhere. Rebuild the image now and then to get a current Chrome.

Chrome runs with `--no-sandbox`, because the container has no privileges for it to build its own. The container is the sandbox, with the same filter in front of it. The limits are higher, and are listed as `browserLimits` in `src/service.ts`. Memory is `sandbox.browserMemoryMb` in the configuration, 2048 by default.

## Signing in

A Job can have logins, which are sites where it may use the owner's account. The main agent gives them to it, like the browser tool, and they come with this image.

`browse --login example.com` signs in, and `browse --as example.com URL...` then opens pages of that site signed in. Scripts use `open({ as: 'example.com' })`. Each site has its own profile in `/workspace/.browser/signed-in`, apart from the ordinary one, and is kept with the Job's files. If the session still works, `--login` says so and does nothing else.

How it works:

1. When a run with logins starts, Dashes also starts `login-server.js` in the container with `docker exec`, as user 1001. The worker is user 1000. Dashes keeps its input and output.
2. `browse --login` asks it to sign in, through the socket `/login/ask.sock`. It opens a Chrome of its own and finds the form.
3. It asks Dashes for the login. Dashes checks that the Job has that site, that the last sign-in was over an hour ago or the owner has asked for something since, and that the site has not refused this password before. The password then goes in through the input.
4. It fills in the form and waits for the result. The worker gets the cookies and storage of the site, and a sentence on how it went.

It fills in only on `https` pages of that site or a subdomain of it, only in forms that send to the same, and only in the username, password and code fields. The username and password can be on one page or two. If the site asks for a code, wants a person, or says AI agents may not use it, it stops and says what the site asks for. It does not tick or solve anything. When the owner texts the code, the next run fills it in on the page that was waiting.

The worker cannot read the password from:

- the process list or the environment, because it is in neither
- the memory, files or input of that Chrome, because they belong to another user and nothing in the container has the privileges to get around that
- a debugging port, because Chrome is driven through a pipe and has none
- the screen or keyboard, because the virtual screen needs a key that only user 1001 can read
- the page, because that Chrome closes before the worker gets the session. Anything the site stored with the password in it is left out

### Changes

Everything that is not marked as reading goes through one path in `src/coordinator.ts`:

1. `mcp gmail reply JSON` in the container checks the arguments and stores the call. Once in a run, the worker is told which arguments it left out, because a reply to message 17 doesn't show the owner who gets it. The worker gets a number, and names the ones that should go ahead in its report. The rest is dropped.
2. The main agent reviews them with the report. It can send the work back or drop them.
3. Dashes texts the owner the whole call, all arguments included, and writes out characters that would be invisible. No agent writes that text. A call that doesn't fit in 6,000 characters is refused.
4. The main agent calls `carry_out` with the words of the owner that say yes. Dashes checks that they are in the message being answered, and that it came after the call had arrived on their screen. A message that Dashes wrote itself, such as the one after a sign-in, never counts.
5. Dashes makes exactly the stored call, once. If the server doesn't answer, or Dashes goes down in the middle, the owner is told that nobody knows whether it went through, and has to say yes again before it is tried a second time.

A repeating Job can do it without asking if the owner said so. The main agent then sets up the Job with their words, and Dashes checks that they wrote them. This can only be set while a message of the owner is answered, so nothing a worker read can add it. In the review the main agent compares each change with those words, and calls `carry_out` if it fits. A Job can do this 20 times a day. After that it asks.

A server can answer with a question for the owner instead, which the MCP version of 2026-07-28 allows and Google does. Dashes texts the question and its choices, and repeats the call with the answer.

An open question lapses after three days. Stopping or changing a Job drops what the owner hasn't seen yet.

Disconnecting an account stops its Jobs and deletes their saved files, reports and pictures. The chat, the threads in T3 and older backups are not changed. Dashes does not revoke the sign-in at the company, because Google ends all of them at once.

What is still possible:

- **The worker has the session.** It can do in the account what a signed-in person can, and could send the cookies to any website, where they work until the site ends the session. On some sites that is enough to change the password or read saved details.
- **Someone else's page on the same site.** The worker can say which page to sign in on. If strangers can put pages of their own on the site or a subdomain of it, one of those could take the password. Save the login for the exact host of the sign-in page, such as `accounts.example.com`, to rule out the others.
- **The site itself.** A site that shows the password after signing in, or stores it scrambled, gives it to the worker.
- **A hole in Linux or Chrome.** Both users share one container, and this Chrome runs without its own sandbox. A page or a worker that breaks out of its user could read the password while it is being filled in.
- **A login sent by text.** It has been through the chat app, T3 and the model, and their copies stay. Dashes removes the password from its own database once the main agent saves the login. If the agent fails to, the text stays there like any other, and a worker for that message sees it.

Logins are in `logins.json` in the state folder, readable only by the user Dashes runs as. They are not encrypted, like the other secrets there. Removing one does not end sessions that Jobs already have.

## Connections

A Job can use the owner's email, calendar and other accounts through MCP servers that the companies run themselves. `src/connections/known.ts` is the list of checked ones. For each, the company's documentation names the address, the sign-in is on the company's own domain, and the sign-in asks for reading only where there is such a choice. `change` holds what to ask for once the owner wants something changed there. To add one, check the same things.

If the owner asks for something that is not connected, the main agent calls `find_connection`. It looks in that list first and then in the public MCP registry, where it only takes servers that are on the domain of the publisher and reached over HTTPS. Packages are never offered, because those would run someone's code on the server.

How it works:

1. The main agent calls `connect_account`. Dashes texts the owner a link, which works for 20 minutes and leads to the sign-in page of the company. That page sends the browser back to `/callback` on port 3774, which `tailscale serve` shows to the owner's devices under https. Dashes asks Tailscale for that address each time. If there is none, the owner sends the address their browser ended on, and Dashes takes the code from it without showing it to an agent. The main agent then gets a message that the owner signed in and carries on. Only servers on the list, or addresses that `find_connection` gave, can be connected this way. `dashes connections add` does the same on the server, and takes a key with `--key`. Both use OAuth with PKCE. The token goes in `connections.json` in the state folder, readable only by the user Dashes runs as.
2. A worker can use the tools that the server marks with `readOnlyHint`. The others are saved apart, as `changes`, and a worker can only prepare a call of those (see below). If a server marks nothing, the owner picks the ones that read with `--tools`.
3. When a run with connections starts, Dashes starts `mcp --serve` in its container with `docker exec` and keeps its input and output. `mcp gmail TOOL JSON` in the container asks it through `/tmp/dashes-mcp.sock`.
4. Dashes checks that the Job has that connection and that the tool is allowed, calls the server itself and sends back the answer. The container never holds the token. Quick checks work the same way.
5. The first time a connection is used, the main agent is told that it has no commands yet and starts a task to write some. These are scripts that answer a common question in one call, where an agent would otherwise need a dozen. A worker saves one with `mcp gmail --save NAME FILE ABOUT`, and every later Job with that connection sees it and runs it with `mcp gmail NAME WORDS`. Dashes itself knows nothing about any one service.

Saved commands are kept in `connections.json` and listed by `dashes connections`. The agent that wrote one had read text from strangers, so Jobs that can reach the web neither get nor save them.

A run with a connection gets a container without any way to the web, unless the Job also has the browser. An email can hold text written to steer an agent. The worker is told to treat it as information, and if it is fooled anyway it has nowhere to send anything.

What is still possible:

- **The model sees it.** What a Job reads goes to the model provider, and into T3's history.
- **The report.** A fooled worker could still write something wrong in its report. The main agent reads that before the owner does.
- **Both at once.** A Job with a connection and the browser can send out what it read. Dashes refuses the first time and says why, and the main agent can insist if the owner asked for something that has to come from the web too.
- **Files that stay.** What a Job saved from an account stays in its files. A Job whose connection was removed still gets no web, but one that is changed to do without the connection does.
- **A standing instruction.** With one, a fooled worker could prepare something the owner never meant, and only the main agent stands in between. The daily limit keeps that small.
- **`readOnlyHint` is the company's word.** For a server that is not on the list, check its tools before relying on it.

## Run tests

Offline unit tests:

```sh
npm test -- test/workspace.test.ts test/workspace-pi.test.ts
```

Real Docker and Pi tests (uses only the named local image and never pulls):

```sh
npm run build
DASHES_DOCKER_SOCKET="$(docker context inspect --format '{{.Endpoints.docker.Host}}' | sed 's|^unix://||')" \
  DASHES_PI_BINARY="$(command -v pi)" \
  DASHES_DOCKER_SMOKE=1 \
  DASHES_WORKSPACE_IMAGE=dashes-worker:dev \
  DASHES_BROWSER_IMAGE=dashes-browser:dev \
  DASHES_WORKSPACE_REQUIRE_CURL=1 \
  npm test -- test/workspace.test.ts test/workspace-pi.test.ts test/workspace-docker.test.ts test/logins-docker.test.ts test/pi-docker.test.ts
```

The defaults are `/usr/local/bin/docker`, `/var/run/docker.sock`, and `python:3.13-alpine`.

## Lifecycle

| Operation | Behavior |
| --- | --- |
| Open | Allows one run per Job and records its container names in `<job>.lock`, creates a fresh container (and optional internal network + egress proxy), and restores the last promoted checkpoint. Different Jobs can run concurrently. |
| Shell | Executes POSIX shell commands from `/workspace` at UID and GID 1000 with a per-operation `DASHES_OP` marker. |
| Files | Lists directories, reads or writes UTF-8 files, reads or writes pictures up to 3 MiB, and reads files for the owner up to 10 MiB, all under `/workspace`. Rejects absolute paths, parent traversal, and symlink traversal. |
| Timeout / Output overflow | Kills the `docker exec` client and kills the command's processes inside the container (matching `DASHES_OP`, process group, session, and descendants). Returns a recoverable error result (`exitCode: 124` for timeout, `125` for combined output limit) so the run stays usable. If cleanup fails, the run is cancelled and destroyed. |
| Checkpoint | Stops background processes, streams a tar archive of the files to disk, keeps symlinks without following them, skips special files with warnings (capped at 50 detailed lines plus a summary count), removes worker (and proxy/network), then atomically renames the archive into place. |
| Cancel | Revokes the run, aborts active commands, force-removes the worker container, force-removes the proxy container, removes the internal network, and removes the lock file. The last promoted checkpoint remains intact. |

## Quick checks

The worker of a repeating Job can leave a shell command in its report. `SandboxRuntime.check` runs it from `/workspace` in a new container with the same image, limits and network filter as a worker run, but without a T3 project or a worker's place. At most two run at once, and never next to another run of the same Job.

| Result | What happens |
| --- | --- |
| Exit 0, no output | Nothing new. The files are saved and only a count is kept. |
| Exit 0 with output | The output is noted, the files are saved, and an agent run starts with the output in its prompt. It is kept until an agent run has dealt with it. |
| Any other exit, 2 minutes over, or files that cannot be saved | A failed check. Its changes to the files are dropped. It runs again within 5 minutes, and the third failure in a row starts an agent run with the error. |

A new or changed check is on trial for three full agent runs. In each, and in the daily one after that, the agent does the whole Job as if there were no check, runs it as well, and has to list what it missed in `check_missed`. An empty list counts as one good run. With anything in it, the report is refused until it brings a different check or drops the old one.

The output is noted before the files are saved. If Dashes stops in between, the check runs again and lines that are already noted are not added twice. The code is in `src/checks.ts` and `runCheck` in `src/coordinator.ts`.

## Configurable limits and defaults

All options are validated with Zod in `DockerWorkspace`.

| Option | Default | Range |
| --- | --- | --- |
| `runSeconds` | `900` (15 min) | `5`–`32400` (9 h) |
| `commandTimeoutMs` | `120_000` (120 s) | `100`–`300_000` (5 min) |
| `requestLimit` | `200` | `1`–`10000` |
| `memoryMb` | `512` | `64`–`8192` |
| `cpus` | `1` | `0.1`–`8` |
| `pidsLimit` | `256` | `16`–`4096` |
| `workspaceSizeMb` | `128` | `4`–`2048` |
| `tmpSizeMb` | `64` | `4`–`1024` |
| `loginSizeMb` | none | `4`–`1024` |
| `openFiles` | `512` | `64`–`65536` |
| `checkpointMaxBytes` | `max(160, 1.5 * workspaceSizeMb)` MiB | `1 MiB`–`4 GiB` |
| `egress` | `false` (`--network=none`) | `boolean` or `EgressOptions` |
| `timezone` | `'UTC'` | IANA name |

Dashes itself gives each worker 4 GB of memory at most (`sandbox.memoryMb` in `config.json`), half of that for files, and 10 GB of network traffic per run. A worker with Chrome has 2 GB (`sandbox.browserMemoryMb`).

`TOOL_BYTES` remains 64 KiB for combined command output and file read/write payloads. Pictures have their own limit. Workspace and scratch tmpfs mounts keep `nosuid,nodev`. Scratch is also `noexec`. With `loginSizeMb`, scratch is shared by both users like `/tmp` on any Linux, and `/login` belongs to user 1001. The workspace allows execution so agents can run tools they install. Both scale `nr_inodes` with their configured sizes. The `fsize` ulimit matches `max(workspaceSizeMb, tmpSizeMb)` and `nofile` matches `openFiles`.

The worker container runs with a read-only root filesystem, `--ipc=none`, `--init`, `--no-healthcheck`, `--log-driver=none`, `--cap-drop=ALL`, `--security-opt=no-new-privileges=true`, root-owned `/bin/sleep` PID 1/2 enforcing `runSeconds`, and UID/GID 1000 for all tool operations. Only the browser that signs in runs as 1001.

## Opt-in egress filtering proxy

Pass `egress: true` or an `EgressOptions` object to allow public HTTP/HTTPS through a per-run Python 3 stdlib proxy container running the same worker image:

| Option | Default | Range |
| --- | --- | --- |
| `enabled` | `true` (when object given) | boolean |
| `maxConnections` | `32` | `1`–`256` |
| `connectTimeoutMs` | `10_000` | `500`–`30_000` |
| `requestTimeoutMs` | `60_000` | `500`–`300_000` |
| `maxTotalBytes` | `100 MiB` | `1 KiB`–`64 GiB` |
| `proxyMemoryMb` | `128` | `32`–`512` |
| `proxyPidsLimit` | `64` | `16`–`256` |
| `outboundNetwork` | `'bridge'` | Docker network name |

Architecture and safeguards:

- Each run creates a dedicated `--internal` Docker network in isolated gateway mode (Docker Engine 27.1 or newer). `--internal` alone still lets a container reach any service listening on the Docker host. The network is labeled `dashes.workspace=true`. The worker container attaches only to that network and receives `HTTP_PROXY`, `HTTPS_PROXY`, `http_proxy`, and `https_proxy` pointing to the proxy container's IP on port `3128`. `NO_PROXY` covers only `127.0.0.1` and `localhost`, which are the container itself, and `NODE_USE_ENV_PROXY` makes Node's `fetch` use the proxy.
- The proxy container runs non-root (`1000:1000`) with a read-only filesystem, all capabilities dropped, `no-new-privileges`, memory/swap/CPU/pids/nofile limits, and attaches to both the run's internal network and `outboundNetwork`. It rejects connections from outside the internal network subnet.
- Supports `CONNECT` and plain HTTP (`GET`, `HEAD`, `POST`, `PUT`, `DELETE`, `PATCH`, `OPTIONS`) on ports `80` and `443` only. Sends `Connection: close` upstream and limits plain HTTP to one request per connection so redirects and subsequent requests are re-validated.
- Rejects blocked hostnames (`localhost`, `host.docker.internal`, `gateway.docker.internal`, `kubernetes.docker.internal`, `metadata*`, `instance-data`, and `.localhost`, `.local`, `.internal`, `.localdomain`, `.home.arpa`, `.docker.internal` suffixes), resolves the hostname once via `socket.getaddrinfo`, refuses if any returned address is non-public, and connects directly to the validated numeric IP (preventing DNS rebinding).
- Blocks explicit Docker network gateway IPs plus loopback, private RFC 1918, link-local/cloud metadata (`169.254.0.0/16`), CGNAT (`100.64.0.0/10`), benchmarking (`198.18.0.0/15`), multicast, reserved, unspecified, documentation, and IPv6 equivalents including IPv4-mapped (`::ffff:0:0/96`), IPv4-translated, NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), 6to4 (`2002::/16`), and Teredo (`2001::/32`).
- Logs only JSON lines with `host`, `port`, and `decision` (`"allow"` or `"deny"`) to stderr with `--log-driver=json-file --log-opt=max-size=1m --log-opt=max-file=1`. No URLs, paths, query strings, headers, or bodies are logged.

## Known limitations

- Destination filtering cannot inspect encrypted TLS traffic; a worker can exfiltrate anything it can read to any allowed public host.
- Shared CDNs and reverse proxies can route requests internally behind a public IP.
- The proxy attaches to `outboundNetwork` (default `bridge`). Although the proxy blocks RFC 1918, link-local, and gateway IPs and drops non-internal client connections, a dedicated outbound network is not created per run to avoid exhausting Docker's default subnet pool.
- A command that exceeds `pidsLimit` (e.g. a fork bomb) may prevent the `kill` recovery `docker exec` from spawning, forcing the run to fall back to cancelling and removing the container.
- A process that escapes both its process group and removes `DASHES_OP` after its parent exits and reparents to PID 1 can evade the targeted `kill_op` scan.
- Files in `/workspace` live in the container's memory, so they count toward `memoryMb`.
- An interrupted Docker `create` or a failed cleanup keeps the `.lock` file, which lists what may be left. The Job's next run, or the next start of Dashes, removes those and carries on.

## Direct Pi binding

`bindPiWorkspace(run)` creates a private Unix socket in `/tmp/dashes-pi-*` bound to one `WorkspaceRun`. Both `bindPiWorkspace` and `callPiWorkspace` default to a `330_000` ms socket timeout (`SOCKET_TIMEOUT_MS`), giving 30 seconds of headroom above the 5-minute maximum `commandTimeoutMs`.

`src/sandbox/runtime.ts` opens one per run and gives its path to the launcher through a one-use binding for the T3 project folder.
