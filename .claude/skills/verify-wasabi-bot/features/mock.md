# Mock

**Mock** is a message context-menu command. A user right-clicks (or long-presses) any message, chooses **Apps › Mock**, and the bot posts that message's text in aLtErNaTiNg CaSe. It uses no OpenAI. Chat doesn't offer it as a tool and bots can't open context menus, so every Mock journey needs a person.

## Sub-features

- `mock` _(human-only)_ reposts the target message's text in alternating case.
- `mock-empty` _(human-only)_ refuses ephemerally for a message that has no text.

## How to get to it (user POV)

- Right-click a message (desktop) or long-press it (mobile), then choose **Apps › Mock**.

## Driving it with verify.mjs

Preconditions:

- `H doctor` is all `ok`, and `Mock` appears in the registered commands.
- A person is in the test server.

- **Mock text.** Have the driver post the source text: `H drive --label mock-source --silent "this bot is great"`. Then run `S=$(H mark)` and start `H await --label mock --since $S` in the background. Ask the person: "In #general, right-click the Wasabi Driver message `this bot is great` and choose **Apps › Mock**." The transcript shows `[/Mock by <user>]` with `tHiS BoT Is gReAt` or the opposite casing, and `spans.json` has `interaction Mock outcome=ok`.
- **Empty message.** Have the driver post an image with no text: `H drive --label mock-empty-source --silent --file .claude/skills/verify-wasabi-bot/fixtures/green-circle.png " "`. Then run `S=$(H mark)` and ask the person: "Use **Apps › Mock** on that image message. What did the bot say?" Run `H traces --label mock-empty --since $S`. It shows `interaction Mock outcome=command_error`, and the person saw `That message has no text to mock.`.
- **Proof.** `mock/transcript.txt` shows the mocked text next to the person's invocation.

## Gotchas

- The span is named `interaction Mock`, not `/mock`.
- Discord can take a minute to show a newly registered context-menu command. If **Apps** has no **Mock**, ask the person to reload their client (Ctrl/Cmd+R) before reporting a failure.
