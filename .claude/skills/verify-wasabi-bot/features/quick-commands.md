# Quick commands

`/flip`, `/choose`, `/roll`, and `/help` answer right away and use no OpenAI. People run them as slash commands. Chat can also run them as tools, so "@Wasabi flip a coin" posts the real `/flip` result followed by a `-# used /flip` footer.

## Sub-features

- `chat-tool-flip` runs `/flip` through chat: `🪙 **Heads**!` or `🪙 **Tails**!`.
- `chat-tool-choose` runs `/choose` through chat: it lists the options and picks one.
- `chat-tool-choose-count` runs `/choose` with a `count` through chat: `Choosing 2 between: …` and two different bold picks joined by `and`.
- `chat-tool-choose-repeated` runs `/choose` with a repeated option: it lists and picks each different option once.
- `chat-tool-choose-single-repeated` runs `/choose` for one pick with a repeated option: it lists every option as given, repeats included.
- `chat-tool-roll` runs `/roll` through chat: `🎲 2d6: 3 + 5 = **8**`, or `🎲 1d20: **17**` for one die.
- `chat-tool-roll-invalid` asks for dice out of range; the command's error says the allowed notation and limits.
- `chat-tool-help` runs `/help` through chat: it lists every command.
- `slash-flip` _(human-only)_ is the direct `/flip` interaction, a public reply within 3 s.
- `slash-choose-too-few` _(human-only)_ is an ephemeral refusal when fewer than 2 non-blank options are given.

## How to get to it (user POV)

- Type `/flip`, `/choose`, `/roll`, or `/help` in a server channel or a DM.
- Ask Wasabi in chat: "@Wasabi flip a coin", "@Wasabi pick between tea and coffee", "@Wasabi roll 2d6 for me".

## Driving it with verify.mjs

Preconditions:

- `H doctor` is all `ok`.

- **Flip.** Run `H drive --label chat-tool-flip "flip a coin for me"`. The reply contains `🪙 **Heads**!` or `🪙 **Tails**!` and the line `-# used /flip`. `spans.json` has a `/flip outcome=ok` span.
- **Choose.** Run `H drive --label chat-tool-choose "use choose to pick between tea and coffee"`. The reply contains `I choose **tea**!` or `I choose **coffee**!` and `-# used /choose`.
- **Choose several.** Run `H drive --label chat-tool-choose-count --expect "Choosing 2 between:" "pick 2 of halo, minecraft and rocket league"`. The reply has `I choose **A** and **B**!` with two different games and `-# used /choose`.
- **Repeated option.** Run `H drive --label chat-tool-choose-repeated --expect "-# used /choose" "use the choose command with count 2 and exactly these options, passing each one as given even though two repeat: halo, halo, portal"`. The reply reads `Choosing 2 between: halo, portal` and picks both. Spans don't record the tool's arguments, so `test/choose.test.ts` is what proves the repeat was dropped by `/choose` and not by the model.
- **Repeated option, one pick.** Run `H drive --label chat-tool-choose-single-repeated --expect "-# used /choose" "use the choose command with no count and exactly these options, passing each one as given even though two repeat: halo, halo, portal"`. The reply reads `Choosing between: halo, halo, portal` and picks one, as before `count` existed.
- **Roll.** Run `H drive --label chat-tool-roll --expect "-# used /roll" "roll 2d6 for me"`. The reply contains `🎲 2d6: A + B = **A+B**` and `spans.json` has a `/roll outcome=ok` span.
- **Help.** Run `H drive --label chat-tool-help "run the help command"`. The reply lists the commands and `-# used /help`.
- **Direct slash (human-only).** Run `S=$(H mark)`, then start `H await --label slash-flip --since $S --contains "🪙"` in the background. Ask the person: "In #general, run `/flip`." The transcript shows `[/flip by <user>]`, and `spans.json` has `interaction /flip outcome=ok` with a small `ageMs`.

## Gotchas

- The model may answer without calling the tool. If `-# used /flip` is missing, the journey failed. Rephrase once, more explicitly ("use the flip command"), then report it.
- `/choose` through chat chooses from the model's arguments, so assert that one of the two options was picked, not which one.
- The 3 s interaction deadline and ephemeral refusals exist only on the direct slash path. Chat proofs say nothing about them.
