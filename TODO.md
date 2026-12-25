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
- A repeating Job can leave a small check that Dashes runs on its own clock without a model. An agent starts only when it finds something, when it fails three times, and once a day.
- The owner can save a login for a site. Dashes fills it in, and the worker is not given the password. Signed-in browsing has its own profile, and a Job signs in once an hour at most unless the owner asks.
- The browser image knows older timezone names such as `America/Indianapolis`.
- The owner connects accounts from the chat. Jobs read them, and Dashes makes a change only after the owner saw it and said yes, or for a repeating Job they told to do it.
- Dashes keeps what the owner says about themselves and shows it to the main agent in every message.
- Disconnecting an account removes what its Jobs saved.
- `npm run trial` runs fixed conversations with a real model and checks what came of them.

## Logins and keys

- [ ] Read and send with a real account. So far it has only been a made-up one.
- [ ] Try logins on real sites. They have only been tried on made-up ones.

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

- [ ] Try quick checks live, with real models writing them, and see how many leave a good one.
- [ ] Let a check listen to a stream. Now each one starts a container, which is too slow for anything under a minute.
- [ ] Different speeds inside one Job: main sites hourly, a wide search every four hours, news daily.

## Smaller

- [ ] Teach workers to mark a parser as unproven until it has seen a real example. The train job's Odakyu parser was written while there were no delays to look at.
- [ ] Hand the list of sent items over when two Jobs are merged.
- [ ] Show how much of an OpenCode Go allowance is used. OpenCode's server knows, but its plugins cannot ask, and a second server on the same database would run unfinished sessions twice.
- [ ] A review sent a Job back by mistake, and its note ("this is actually a text draft") was saved as a correction. Let the review drop a correction.
- [ ] Voice messages. Dashes says it cannot hear them.
