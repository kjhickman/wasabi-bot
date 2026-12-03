# Chat replies

When someone (a person or another bot) @mentions Wasabi in a server channel, or DMs it, Wasabi shows typing, reads recent channel history, and replies using OpenAI. In a server, its message is a Discord reply to theirs. It stays silent for messages that don't mention it, and it never answers its own messages.

## Sub-features

- `chat-mention` replies to an @mention as a reply to that message.
- `chat-history` uses earlier messages in the channel as context.
- `chat-ignored` stays silent for a message that doesn't mention it.
- `chat-dm` _(human-only)_ replies to a DM without needing a mention.

## How to get to it (user POV)

- In a server channel, type `@WasabiBot` followed by a message.
- Open a DM with the bot and send any message.

## Driving it with verify.mjs

Preconditions:

- `H doctor` is all `ok`, and `.dev.vars` holds a real OpenAI key.

- **Mention.** Run `H drive --label chat-mention "what is 2+2? answer in one word"`. The transcript shows Wasabi's `[reply to <driver id>]: Four.` (or similar). `spans.json` has `chat outcome=ok` with `dm: false`, `use: counted`, and the driver's `userId`.
- **History.** Right after the mention, run `H drive --label chat-history "what did I just ask you? quote it"`. The reply refers to 2+2, and the `chat` span's `history` attribute is at least 1.
- **Ignored.** Run `H drive --label chat-ignored --silent "hello everyone, just chatting"`. The output ends with `Liveness unproven: nothing mentioned Wasabi after <driver id>.` and `Wasabi stayed silent for 20s, as expected.`, and `spans.json` has no `chat` span. `H smoke` proves liveness. Its `chat-ignored` check runs after the radio lane and fails if Wasabi answered none of that lane's mentions.
- **Usage.** Run `H sql --label chat-mention "SELECT kind, user_id, at FROM usage ORDER BY id DESC LIMIT 2"`. The newest rows are `text` rows for the driver's user ID.
- **DM (human-only).** Run `S=$(H mark)`, ask the person to DM the bot `hi`, then run `H traces --label chat-dm --since $S`. It shows a `chat` span with `dm: true, outcome=ok`. Have the person confirm the reply's text.

## Gotchas

- Replies take 3–30 s. `drive` waits up to 180 s.
- `#general` history is long, and the `chat` span's `history` attribute shows how many messages were sent. Earlier verification chatter can steer the model, so phrase checks so that old context doesn't matter.
- Bots cannot DM bots. That is why `chat-dm` needs a person.
- Wasabi answers _any_ bot that mentions it. Another bot in the channel that also answers mentions could ping-pong with it. Keep the test servers to Wasabi and the driver.
