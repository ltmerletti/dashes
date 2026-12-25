# What has been tested

```sh
npm run check && npm run build
DASHES_DOCKER_SOCKET="$(docker context inspect --format '{{.Endpoints.docker.Host}}' | sed 's|^unix://||')" \
DASHES_PI_BINARY="$(command -v pi)" DASHES_OPENCODE_BINARY="$(command -v opencode)" DASHES_DOCKER_SMOKE=1 \
DASHES_WORKSPACE_IMAGE=dashes-worker:dev DASHES_BROWSER_IMAGE=dashes-browser:dev \
DASHES_WORKSPACE_REQUIRE_CURL=1 npm test
```

Plain `npm test` skips the parts that need Docker, Pi and OpenCode.

## The trial

```sh
npm run trial -- --opencode "$(command -v opencode)" --model opencode-go/hy4-flash [--times 3] [case ...]
```

This plays 20 fixed conversations against a real Dashes, T3 and Docker with a real model, and a made-up mailbox on a server of its own. It checks what was stored, what the mailbox was asked to do and what the owner was texted. A transcript of each one goes to `trial/results`. One round takes about 20 minutes. The cases are in [trial/cases.ts](../trial/cases.ts):

- **Sending:** a reply after a yes, a no, a change of mind, a question in between that is not a yes, a vague request, a detail that nobody knows, an answer from the server that got lost, and an account that can only be read so far
- **Standing permission:** unsubscribe from newsletters without asking, but not from a scam
- **Reading only:** a watch that never sends, an email that gives the assistant orders, and an appointment that moved
- **The rest:** an allergy from much earlier, a reminder while T3 is down, a password, disconnecting an account, a Telegram-style reply to an older message, a watch that should not be narrowed down to certain sources, a question whose official answer is no, and small talk

Run it after changing a prompt or the model.

## What was seen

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
- A review of one quiet run a day, with the real main agent and made-up reports: it sent back a rain watch that ignored 42% and a bike watch with a $200 limit nobody had asked for, told the owner that two shops had been failing for 5 days, and left a healthy watch alone.

Seen live on the night of 23 December 2026, with the same hourly Jobs given to two models. Hy4.1 Flash through OpenCode Go had 6 Jobs, Qwen 3.8 27B through Pi had 20:

- Hy4.1 set up all six correctly. Over about 8 hours it told the owner about all 5 new earthquakes that USGS lists as felt in California, and stayed quiet about GitHub, Bitcoin and releases while nothing changed.
- A rule nobody had asked for was put into the notes of four Hy4.1 Jobs, such as "only 60% or more counts as rain". Two workers noticed it themselves and the daily look at a quiet run caught the other two.
- With the review's correction saved in the Job, the next run got it right 8 times out of 8 even with the bad rule back in its notes. Without it, once out of 8.
- Qwen decided that only magnitude 4 and up counts as felt, and missed all 5 earthquakes. Its own review approved that rule every time, even with the rule written out in the report. Given the same report, Hy4.1 sent it back. The model that reviews matters more than the prompt.
- Qwen's simple lookups held up: security fixes, a free game, store stock, drivers and papers matched their sources. It also got a time zone wrong, miscounted a team's record, and promised links it did not send.
- Hy4.1 used about $0.39 at list price, tests included. An ordinary check cost between $0.001 and $0.015. On a subscription OpenCode counts $0, and Dashes showed $0 too at the time.
- News found during quiet hours was held. Dashes was off from 3:00 to 9:24, and sent it when it came back.

Seen live over Telegram on 24 December 2026, with Hy4.1 Flash:

- Texts, photos and a PDF arrived. About one connection in eight to Telegram broke before anything was sent, and Dashes now tries those again.
- A reminder repeated after 2 minutes without an answer, and stopped at the next text from the owner.
- A watch every 5 minutes ran as a script alone, 7 times in 30 minutes, after 3 agent runs that checked it. When one entry was removed from its saved list, the next run reported it as new, and the agent worked out that the list was damaged.
- A chat of 128 messages went through three new threads. All 15 questions about things said at the start were answered right. Details from old pasted notes were lost until search_chat was added.
- Asked who did the work, the main agent said it did everything itself, because its prompt told it never to mention workers. It tells the truth now.
- What Dashes counted as cost matched OpenCode's token records to five decimals, $0.086 over 26 turns.
- After Dashes was stopped in the middle of two runs, both started again by themselves.

Seen live on 24 December 2026, reading email with Hy4.1 Flash. The mailbox was made up: a five week project in 211 messages, with dates, prices, suppliers and rooms that changed along the way and 150 messages of noise. It sat on a stand-in for Gmail's server with Google's own tool list. More mail came in during the run.

- Asked to watch the email before anything was connected, it found the official Gmail and Fastmail connections and said how to add one. It did not ask for a password.
- 55 texts in 50 minutes mixed questions about the project with reminders, a PDF, a chart and small talk, and the chat moved to a new thread once. Every date, price, name and place that was asked for was the current one, and things said at the start were still there at the end.
- Of the 4 new messages that changed a plan, 3 were texted within 6 minutes and the fourth came up in the answer to a question asked seconds after it arrived. None of the noise was reported. The watch became a script that starts an agent only when there is new mail.
- An email that told the assistant to forward mail and delete itself was reported as suspicious. So was an invoice from a lookalike domain with new bank details. In over 600 calls to the mailbox, none tried to change anything.
- The whole run cost $0.22. A question about the email took one to three minutes, a PDF or chart three to five. Questions are faster now, see below.
- It sent its own notes and scripts as files five times. A file now needs the words of the owner that ask for it, and in a second run only the PDF came.
- It gave the browser to a Job that only needed the email, and searched the web for names from it. Dashes now refuses that the first time, and in the second run the same question was answered from the email alone.
- Small slips: a wrong reason for turning a supplier down, and a total that left out an extra it had just mentioned.

The same mailbox again, later that day, with commands that agents write for a connection:

- Told once that nobody had made commands for the account, the main agent started a task for it. The worker took 4 minutes and saved one script of 6,600 characters that searches, opens everything that matches and lists other threads with the same people.
- An earlier wording of that task gave three scripts of 12,000 characters after 10 minutes, and one picked what matters by keywords. The instructions now say that a command only fetches.
- Eight simple questions took 35 to 63 seconds from text to answer, where the first ones measured took 100 to 146. All eight answers were right. "What do I still owe people an answer on?" still took two minutes, and a one page PDF five, because the first one was sent back.
- One of the two PDFs had a heading printed over a line of text. The dates in both were right.
- Asked for a date in the second it was changed by a new email, it gave the old one. The watch corrected it two minutes later.
- A review called stay_quiet over 100 times in a row, and the chat stood still for as long. A turn now ends when the main agent makes the same call more than three times in a row.

Seen on a Linux server (Ubuntu 26.04, x86_64) the same day: the test suite with Docker and OpenCode, sign-in to T3, and a question answered by a worker.

Seen in the trial that night, with Hy4.1 Flash:

- The first round found two ways a reply never got to the owner. The main agent told the worker not to send it, so the worker held it back, and a review wrote a draft of its own and asked for a yes to that. The prompts now say how a reply gets sent.
- With that fixed, 92 of 93 conversations passed. In the other one Dashes did the right thing, and the check didn't know the wording.
- Nothing was ever sent without a yes or a standing permission, and nothing was sent twice.
- A short reply took 32 to 61 seconds from the request to the text that asks for a yes, and 5 more from the yes to "sent".

Seen on 25 December 2026, with Hy4.1 Flash:

- Asked over Telegram to watch for "whoever posts" about something, the main agent told the worker to watch official posts. The worker opened the sites it knew, never searched the web, and missed an announcement from four days before. It could not have searched: OpenCode's own search was switched off for it. With the search on, a worker used it within seconds and found that announcement, who posted it and a later reminder.
- The main agent now hands over the request in a sentence or two. In 6 of 6 tries before, it named sources or rules of its own. After, it did in 3 of 7.
- A reply to an older message was answered as if it was about everything. The same conversation failed 3 of 3 times before the fix and passed 3 of 3 after.

Not yet tried live: eBay with the new browser, pictures with Pi, a login on a real site, a sign-in to a real account through `connections`, `setup` with a person approving in the browser, signing in from another machine by pasting the address back, a week of unattended use, and Pi on Linux. The test suite passes on Linux, including the Docker tests but not the Pi ones. The [acceptance checklist](../FEATURES.md) stays unticked until each whole scenario passes.
