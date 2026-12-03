# Quick commands

`/flip`, `/choose`, and `/help` answer right away and use no OpenAI. People run them as slash commands. Chat can also run them as tools, so "@Wasabi flip a coin" posts the real `/flip` result followed by a `-# used /flip` footer.

## Sub-features

- `chat-tool-flip` runs `/flip` through chat: `🪙 **Heads**!` or `🪙 **Tails**!`.
- `chat-tool-choose` runs `/choose` through chat: it lists the options and picks one.
- `chat-tool-help` runs `/help` through chat: it lists every command.
- `slash-flip` _(human-only)_ is the direct `/flip` interaction, a public reply within 3 s.
- `slash-choose-too-few` _(human-only)_ is an ephemeral refusal when fewer than 2 non-blank options are given.

## How to get to it (user POV)

- Type `/flip`, `/choose`, or `/help` in a server channel or a DM.
- Ask Wasabi in chat: "@Wasabi flip a coin", "@Wasabi pick between tea and coffee".

## Driving it with verify.mjs

Preconditions:

- `H doctor` is all `ok`.

- **Flip.** Run `H drive --label chat-tool-flip "flip a coin for me"`. The reply contains `🪙 **Heads**!` or `🪙 **Tails**!` and the line `-# used /flip`. `spans.json` has a `/flip outcome=ok` span.
- **Choose.** Run `H drive --label chat-tool-choose "use choose to pick between tea and coffee"`. The reply contains `I choose **tea**!` or `I choose **coffee**!` and `-# used /choose`.
- **Help.** Run `H drive --label chat-tool-help "run the help command"`. The reply lists the commands and `-# used /help`.
- **Direct slash (human-only).** Run `S=$(H mark)`, then start `H await --label slash-flip --since $S --contains "🪙"` in the background. Ask the person: "In #general, run `/flip`." The transcript shows `[/flip by <user>]`, and `spans.json` has `interaction /flip outcome=ok` with a small `ageMs`.

## Gotchas

- The model may answer without calling the tool. If `-# used /flip` is missing, the journey failed. Rephrase once, more explicitly ("use the flip command"), then report it.
- `/choose` through chat chooses from the model's arguments, so assert that one of the two options was picked, not which one.
- The 3 s interaction deadline and ephemeral refusals exist only on the direct slash path. Chat proofs say nothing about them.
