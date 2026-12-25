# Telegram Adapter

`src/telegram/` implements the Telegram Bot API channel adapter (`TelegramChannel`) and the private CLI pairing handshake (`pairTelegram`).

## Exports

From `src/telegram/index.ts`:

- `TelegramChannel` — implements `Channel` from `../contracts.js`.
  - `new TelegramChannel({ token, chatId, userId, ...optional })`
  - `receive(offset, accept, signal)` — long-polls `getUpdates` (`allowed_updates: ['message']`), ignores unpaired updates, downloads photos, preserves `replyTo`, and calls `accept(inbound)` before advancing the offset.
  - `send(text, signal, picture?)` — makes a single `sendMessage` request to the paired chat, or `sendPhoto` with the text as its caption, and returns `{ messageId }`. Never retries automatically.
- `pairTelegram(token, showLink, confirm, signal, options?)` — validates the bot token via `getMe`, shows a short-lived single-use `https://t.me/<bot>?start=<nonce>` deep link, polls for a matching private `/start <nonce>` message, requires local `confirm({ chatId, userId })`, and returns `{ chatId, userId, offset }`.
- Error classes: `TelegramError`, `TelegramSendError` (`outcome: 'rejected' | 'unsent' | 'uncertain'`), `TelegramApiError`, `TelegramPairingError`.

## Pairing flow

1. The CLI collects the BotFather token via a hidden prompt (handled outside this module).
2. `pairTelegram` verifies the bot identity with `getMe` and generates a 192-bit random base64url nonce (default TTL: 5 minutes).
3. `showLink(url)` prints `https://t.me/<bot>?start=<nonce>`.
4. Only private non-bot messages matching `/start <nonce>` (or `/start@<bot> <nonce>`) are considered. Comparison uses `crypto.timingSafeEqual`.
5. `confirm({ chatId, userId })` must approve locally before access is granted.
   - Returning `false` rejects and consumes the link; start a new `pairTelegram` call for a fresh nonce.
   - Returning `true` after expiry or abort throws instead of granting access.
6. The returned `offset` points to `update_id + 1` so the pairing command is not reprocessed as a chat message.

## Receiving and offset durability

- Run one poller per bot token.
- Updates are sorted by `update_id` ascending before processing.
- For a paired private text message, `accept(inbound)` is awaited before `nextOffset` advances to `update_id + 1`. If `accept` throws, the offset does not advance and the error propagates.
- Photos, and image files sent as documents, are downloaded in the largest size up to 3 MiB, with three tries. Photos sent together arrive as one message.
- A voice message, video or other file is passed on with its kind in `unread`, so the owner is told that it cannot be read.
- Unpaired senders, mismatched chats, group chats, bots, service messages, and malformed message payloads are ignored and skipped in memory so polling cannot stall on spam.
- Transient poll errors (network errors, 5xx, 429, 409) trigger capped exponential backoff honoring `retry_after`.
- Fatal auth errors (HTTP 401/404) throw immediately so the caller can handle token revocation.
- A poll that gets no answer is dropped 15 seconds after the long-poll time, so a connection that died while the computer slept recovers quickly.
- After two days without an update the offset is forgotten, because Telegram may restart its numbering after a quiet week.
- Telegram retains pending updates for up to 24 hours; outages beyond that window may miss owner messages.

## Outbound delivery

- `send(text, signal)` validates non-empty text within Telegram's 4096-character limit and makes exactly one `POST` to `sendMessage`.
- On network errors, aborts during flight, HTTP 408/5xx, malformed 2xx responses, or missing `message_id`, it throws `TelegramSendError` with `outcome: 'uncertain'`.
- If the request never connected, was aborted beforehand, or got HTTP 429, the outcome is `'unsent'`, with `retryAfterSeconds` when Telegram gives it. The coordinator sends these again by itself.
- On validation failures or any other HTTP 4xx, the outcome is `'rejected'`.
- After `'uncertain'` or `'rejected'`, the coordinator asks the owner whether to send it again. `send` never retries automatically.

## Replies, typing and the menu

- When the owner replies to a message, `replyTo` is its ID and `quote` is the part they picked, if any. The coordinator looks up what that message was about.
- `typing` shows "typing" for about 5 seconds. The coordinator repeats it while the main agent works on an answer.
- `offer` sets the commands that Telegram shows in the menu next to the text field.

## Security notes

- Telegram bot chats are cloud chats and are **not** end-to-end encrypted. Keep credentials, account grants, sensitive approvals, and high-sensitivity data out of Telegram messages.
- Bot tokens are validated against whitespace and URL delimiters, sent with `redirect: 'error'`, and redacted from thrown error messages and sanitized causes.
- Do not commit real bot tokens or run live Telegram calls from tests.

## Testing

`test/telegram.test.ts` uses Vitest and an injected fake `fetch` implementation to cover pairing, offset durability, unpaired filtering, reply preservation, backoff, error handling, token redaction, and uncertain sends without external network access.
