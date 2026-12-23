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
- when a check does not clear, starts a page for the owner and prints its link. The owner taps what the site waits for and presses Done, and the clearance is saved with the Job's files
- leaves a part of a site alone for half an hour once it refuses, unless told `--anyway`
- saves a screenshot and the largest photos as JPEG files with `--pictures FOLDER`

The page is served by `handoff` in the container, which is `sandbox/browser/handoff.js`. Only one page is open at a time, it lasts 20 minutes without being touched, and it closes by itself when the run ends. The link is `http://ADDRESS:PORT/TOKEN`, with a free host port and 32 random hex characters, and the address is the machine's Tailscale one if it has one. The page shows a live picture of the browser, and taps, scrolling, typing and Enter are passed to it. `/workspace/.browser/handoff.json` holds the link while the page is open, and `/workspace/.browser/cleared.json` says a page was got past. A page the owner got through is opened first on the next run. The clearance cookie is written to `cookies.json` every few seconds, so it also survives the run ending.

The workspace network is internal, so its own published ports do nothing. The port goes on the egress proxy, which is on both networks, and a small forwarder there carries connections to the workspace. That is why `page` is only honoured when egress is on. `page` is set on the browser workspace in `src/service.ts`, and `PAGE_FORWARD` in `src/workspace/docker-workspace.ts` is the forwarder.


`sandbox/browser/open.js` is the only file that knows the browser and the driver. [Patchright](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright) is Playwright changed so that pages cannot tell they are being driven. To use another driver with Playwright's interface, change that file and the line in `sandbox/browser/package.json`.

It is real Chrome in an ordinary window on a virtual screen, with the owner's timezone and without the switches that Playwright adds for testing. Its user agent, brands, screen and graphics are its own, so they agree with each other. The profile, with its cookies, is kept in the Job's files. Nothing is signed in. Rebuild the image now and then to get a current Chrome.

Chrome runs with `--no-sandbox`, because the container has no privileges for it to build its own. The container is the sandbox, with the same filter in front of it. The limits are higher, and are listed as `browserLimits` in `src/service.ts`. Memory is `sandbox.browserMemoryMb` in the configuration, 2048 by default.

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
  npm test -- test/workspace.test.ts test/workspace-pi.test.ts test/workspace-docker.test.ts test/pi-docker.test.ts
```

The defaults are `/usr/local/bin/docker`, `/var/run/docker.sock`, and `python:3.13-alpine`.

## Lifecycle

| Operation | Behavior |
| --- | --- |
| Open | Allows one run per Job and records its container names in `<job>.lock`, creates a fresh container (and optional internal network + egress proxy), and restores the last promoted checkpoint. Different Jobs can run concurrently. |
| Shell | Executes POSIX shell commands from `/workspace` at UID and GID 1000 with a per-operation `DASHES_OP` marker. |
| Files | Lists directories, reads or writes UTF-8 files, and reads or writes pictures up to 3 MiB under `/workspace`. Rejects absolute paths, parent traversal, and symlink traversal. |
| Timeout / Output overflow | Kills the `docker exec` client and kills the command's processes inside the container (matching `DASHES_OP`, process group, session, and descendants). Returns a recoverable error result (`exitCode: 124` for timeout, `125` for combined output limit) so the run stays usable. If cleanup fails, the run is cancelled and destroyed. |
| Checkpoint | Stops background processes, streams a tar archive of the files to disk, keeps symlinks without following them, skips special files with warnings (capped at 50 detailed lines plus a summary count), removes worker (and proxy/network), then atomically renames the archive into place. |
| Cancel | Revokes the run, aborts active commands, force-removes the worker container, force-removes the proxy container, removes the internal network, and removes the lock file. The last promoted checkpoint remains intact. |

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
| `openFiles` | `512` | `64`–`65536` |
| `checkpointMaxBytes` | `max(160, 1.5 * workspaceSizeMb)` MiB | `1 MiB`–`4 GiB` |
| `egress` | `false` (`--network=none`) | `boolean` or `EgressOptions` |
| `timezone` | `'UTC'` | IANA name |

Dashes itself gives each worker 4 GB of memory at most (`sandbox.memoryMb` in `config.json`), half of that for files, and 10 GB of network traffic per run. A worker with Chrome has 2 GB (`sandbox.browserMemoryMb`).

`TOOL_BYTES` remains 64 KiB for combined command output and file read/write payloads. Pictures have their own limit. Workspace and scratch tmpfs mounts keep `nosuid,nodev`. Scratch is also `noexec`. The workspace allows execution so agents can run tools they install. Both scale `nr_inodes` with their configured sizes. The `fsize` ulimit matches `max(workspaceSizeMb, tmpSizeMb)` and `nofile` matches `openFiles`.

The worker container runs with a read-only root filesystem, `--ipc=none`, `--init`, `--no-healthcheck`, `--log-driver=none`, `--cap-drop=ALL`, `--security-opt=no-new-privileges=true`, root-owned `/bin/sleep` PID 1/2 enforcing `runSeconds`, and UID/GID 1000 for all tool operations.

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
