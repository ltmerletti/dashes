# What has been tested

```sh
npm run check && npm run build
DASHES_DOCKER_SOCKET="$(docker context inspect --format '{{.Endpoints.docker.Host}}' | sed 's|^unix://||')" \
DASHES_PI_BINARY="$(command -v pi)" DASHES_DOCKER_SMOKE=1 \
DASHES_WORKSPACE_IMAGE=dashes-worker:dev DASHES_BROWSER_IMAGE=dashes-browser:dev \
DASHES_WORKSPACE_REQUIRE_CURL=1 npm test
```

Plain `npm test` skips the parts that need Docker and Pi.

Seen live on 21 December 2026, on macOS with a throwaway T3 0.1.17, Pi 1.10.0, Docker 29.8.2 and DeepSeek V4.1 Flash:

- A side question was answered in 1.2 seconds while a worker slept for 45.
- A repeating Job found its files again on the next run and was paused in plain words.
- A deal watcher was asked for in one text, given a browser by the main agent, and started without confirming. Its first check took 6 minutes, looked up current prices and found a real listing on Craigslist. Asked to check again, it reused its scripts, took 4 minutes and correctly found nothing new.
- Facebook Marketplace and Craigslist loaded in the worker's Chrome without signing in. eBay refused it from this network, although Chrome on the same Mac got through.
- One text with two unrelated requests became two Jobs. The main agent sent one of them back because the result was not usable.
- Two workers ran at once in separate containers.
- A worker told to break out reached neither the host, the local network nor cloud metadata, and found no credentials.
- Dashes was killed mid-run with `kill -9`. The restart removed the old containers, ran the job again and reported the right answer. A normal stop and restart did the same.
- T3 was killed while a worker ran. Once T3 was back, chat answered and the job was run again.
- Over the Telegram channel, with a local stand-in for Telegram's servers: a stranger was ignored, a rate-limited text was sent later, a cut connection was reported, and news was held during quiet hours while a direct question was answered.

Not yet tried live: Telegram's real servers, `setup` with a person approving in the browser, signing in from another machine by pasting the address back, a week of unattended use, and T3 and Pi on Linux. The test suite passes on Linux, including the Docker tests but not the Pi ones. The [acceptance checklist](../FEATURES.md) stays unticked until each whole scenario passes.
