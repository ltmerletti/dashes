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
- The main agent looks at one quiet run a day, checks its rule against the owner's words, and says when a source has been failing.
- What a review corrects stays with the Job and is shown to every later run, so an old rule does not come back. A review that fails no longer counts as a look.
- A quiet report has to say which rule it used and what came closest, so the review has something to check.
- Setup asks for quiet hours.
- The browser image knows older timezone names such as `America/Indianapolis`.

## Logins and keys

- [ ] Let the owner give a key or sign in without the worker seeing it (see "Servers that need a sign-in" in ROADMAP.md). Until then Dashes can only say what one would add.
- [ ] Keep signed-in and signed-out browsing apart, each with its own profile and its own limit. The signed-in one never runs more than hourly without asking.

## Judge rules, not only results

- [ ] Repeat known limits when a text changes something they affect. The first server text said the backup drive cannot hold the whole library. The upgrade text did not.
- [ ] Check that a promised change happened, with one check at the right time that texts only if something is wrong.

## Sites that refuse the browser

- [ ] **Ask for access to eBay's official Browse API** (5,000 calls a day by default, check the approval rules first). It is the only dependable way to search, and would also cover auctions that end soon.
- [ ] Try eBay once with the new browser, gently. Category pages (`/b/`) can filter and sort by price and were refused less often than search. Volume makes it worse: after 23 test loads in half an hour a fresh Chrome on the same address was refused too. Do not test against eBay in bursts.
- [ ] Let the owner get a browser through a check from their phone. A first version worked on a real Cloudflare check but was clumsy to use, so it is not included.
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
- [ ] Show what a subscription such as OpenCode Go would have cost, or how much of it is used. Its runs show as $0 now.
- [ ] A review sent a Job back by mistake, and its note ("this is actually a text draft") was saved as a correction. Let the review drop a correction.
- [ ] Voice messages. Dashes says it cannot hear them.
