# What has been tested

```sh
npm run check && npm run build
DASHES_DOCKER_SOCKET="$(docker context inspect --format '{{.Endpoints.docker.Host}}' | sed 's|^unix://||')" \
DASHES_PI_BINARY="$(command -v pi)" DASHES_OPENCODE_BINARY="$(command -v opencode)" DASHES_DOCKER_SMOKE=1 \
DASHES_WORKSPACE_IMAGE=dashes-worker:dev DASHES_BROWSER_IMAGE=dashes-browser:dev \
DASHES_WORKSPACE_REQUIRE_CURL=1 npm test
```

Plain `npm test` skips the parts that need Docker, Pi and OpenCode.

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

Seen live on 22 December 2026, the same way but with OpenCode 2.6.7 and SubQ Savant 1.4 Free:

- Thirteen texts, from a simple question to a watch for a new listing, each became the right thing: an answer, a one-time task, a follow-up to an earlier task or a repeating Job.
- A repeating Job went through 436 merged changes in 8 minutes. It ruled out 321 by the files they touched and read 51 closely. An earlier version read all 436 with 28 helpers in 30 minutes and found no more.
- Asked which finding to deal with first, the Job checked them against the code and ranked them.
- The first check and an extra check the owner asked for were reported even with nothing new.
- eBay refused its search page, so the worker used Bing's copy of the listings and said so. It took 13 minutes.
- OpenCode's count of $0 reached the main agent. No model with a price has been tried on OpenCode.

Seen live on 23 December 2026, with OpenCode and SubQ Savant 1.4 Free again:

- Sent a photo of a Raspberry Pi and asked what one costs, the main agent recognised the model from the photo. The worker got the photo too, found the price at an official reseller, looked at the shop's picture to compare, and sent it back.
- A watch for used road bikes read 163 Craigslist and 86 Facebook Marketplace listings without being refused. Craigslist blocked `curl` from the same container. The report had 16 matches, photos of the best three, and what a Facebook login would add and risk.
- That first run took 56 minutes, because the worker kept improving its script while the owner waited. First runs are now told to report once they have a good answer. The next new watch, for an office chair, reported two finds with photos after 6 minutes.
- The bike worker left one command behind. The second check ran it, opened the one new listing and was done in 2 minutes 21 seconds.
- With both places taken by other work, a new question started at once in the extra one.
- The owner's own OpenCode server started while the bike watch was running, and picked up none of its sessions.
- On two pages that test for automated browsers, the old browser was called a bot and the new one was not. A Cloudflare check that the old `browse` gave up on after 2 seconds let the new one in after 8, because it now waits. Another Cloudflare page was still checking after 25 seconds, and nobody looked at what it was asking for. Amazon showed a notice about unauthorized AI agents in place of the search results, with a Continue button. Dashes stops at that notice now.
- In a container, against a fake check page: the first `browse` started a page for the owner and printed its link, a tap sent over HTTP on that page reached the real browser, Done wrote the clearance, the next `browse` opened the page first and read it. The clearance cookie came through too. This is `a check asks the owner, and their tap clears it for the next run` in `test/workspace-docker.test.ts`.

Not yet tried live: a real Cloudflare page cleared through the page by hand, eBay with the new browser or its page, pictures with Pi, Telegram's real servers, `setup` with a person approving in the browser, signing in from another machine by pasting the address back, a week of unattended use, and T3 and Pi on Linux. The test suite passes on Linux, including the Docker tests but not the Pi ones. The [acceptance checklist](../FEATURES.md) stays unticked until each whole scenario passes.
