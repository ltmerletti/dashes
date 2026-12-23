# To do

Findings from the 12-hour test on December 22 and 23, 2026 (35 Jobs, 370 finished runs), and from four days of an hourly deal watch the owner ran in another assistant.

## Done since

- Dashes has its own OpenCode database, so no other OpenCode server picks up its sessions. There is a test for it.
- The review tells the owner once what a login or key would add, and its risk.
- What the owner asks for goes before scheduled runs, with one extra place when all are taken.
- `browse` waits out checks on visitors, spaces out pages of one site, and leaves a part of a site alone for half an hour once it refuses.
- The agent in charge of a repeating Job turns what it does every run into one command, and does not replace good saved data with nothing.
- The owner's own words stay with the Job. The worker and the review both see them.
- Pictures go both ways, and `browse` can save them.
- `browse` opens a page the owner taps on from their phone and prints the link. Taps, scrolling, typing and Enter reach the real browser, the clearance is saved, and the page is opened again first on the next run.
- Setup asks for quiet hours.
- The browser image knows older timezone names such as `America/Indianapolis`.

## Logins and keys

- [ ] Let the owner give a key or sign in without the worker seeing it (see "Servers that need a sign-in" in ROADMAP.md). Until then Dashes can only say what one would add. The page has a text field, so the owner can already sign in by hand on the pages Dashes opens, but nothing keeps that apart from ordinary browsing.
- [ ] Keep signed-in and signed-out browsing apart, each with its own profile and its own limit. The signed-in one never runs more than hourly without asking.

## Judge rules, not only results

- [ ] **Look at some quiet runs.** After the first run, a quiet report never reaches the main agent (`complete` in `src/coordinator.ts`). A wrong rule can stay quiet forever. Review one now and then, or when a quiet report lists near misses. In the test, a rain watch chose "50% or more" by itself and stayed quiet at 42% for about five hours.
- [ ] Repeat known limits when a text changes something they affect. The first server text said the backup drive cannot hold the whole library. The upgrade text did not.
- [ ] Check that a promised change happened, with one check at the right time that texts only if something is wrong.
- [ ] Tell the owner when a source was down for a run or two.

## Sites that refuse the browser

- [ ] **Ask for access to eBay's official Browse API** (5,000 calls a day by default, check the approval rules first). It is the only dependable way to search, and would also cover auctions that end soon.
- [ ] Try eBay once with the new browser, gently. Category pages (`/b/`) can filter and sort by price and were refused less often than search. Volume makes it worse: after 23 test loads in half an hour a fresh Chrome on the same address was refused too. Do not test against eBay in bursts.
- [ ] A picture puzzle or code entry still needs the owner's own eyes and keyboard. The page carries them, but nothing reads the puzzle for her.
- [ ] When a site wants a person and the owner is asleep, the page is gone after 20 minutes and no new one is made for half an hour. Say so in the text, and think about a longer-lived page.
- [ ] Share what each site refused between Jobs, so the next one starts from there. Each Job now remembers only its own.
- [ ] A short wait in the egress proxy. Let the proxies share the last visit per site and hold a new Job's first connection for a second or two, never longer than 5.

## Fast checks without an agent

- [ ] **Let a Job leave a small check that Dashes runs on its own clock**, in the same container setup, without a model. It wakes the agent only when the check says something happened. Needed for anything faster than the 5-minute minimum, such as a price crossing a line or auctions in their last 15 minutes. 223 of the 370 runs were quiet and finished in under a minute, so it would also remove most agent runs.
  - Text on crossing the line, not on every tick below it. Set a line for "back above".
  - Report a check that fails several times in a row.
  - Prefer an API or stream to reloading a page.
- [ ] Different speeds inside one Job: main sites hourly, a wide search every four hours, news daily.

## Smaller

- [ ] Teach workers to mark a parser as unproven until it has seen a real example. The train job's Odakyu parser was written while there were no delays to look at.
- [ ] Hand the list of sent items over when two Jobs are merged.
- [ ] Voice messages. Dashes says it cannot hear them.
