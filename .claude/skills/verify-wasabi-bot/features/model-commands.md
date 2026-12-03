# Model commands

`/conch` answers a yes/no question, `/caption` writes a meme caption for an image, `/imagine` generates an image, and `/edit` changes an uploaded image. All four call OpenAI. Through chat they reuse the chat reply's Use (`use: covered`). Through chat, `/caption` is text-only and returns just the caption. `/imagine` and `/edit` attach the resulting image.

## Sub-features

- `chat-tool-conch` quotes the question and answers `Yes`, `No`, or an unsure answer.
- `chat-tool-caption` posts a caption for the attached image (text only in chat).
- `chat-tool-imagine` posts a generated image file.
- `chat-tool-edit` posts a changed copy of the attached image.
- `usage-counted` records one `text` row per chat reply, while the tool settles as `covered`.
- `slash-model` _(human-only)_ covers the direct slash forms, including the deferred "thinking…" message for image commands.

## How to get to it (user POV)

- `/conch question:<text>`, `/caption image:<upload>`, `/imagine prompt:<text>`, `/edit image:<upload> prompt:<text>`.
- Ask Wasabi in chat, attaching the image to the same message for caption and edit.

## Driving it with verify.mjs

Preconditions:

- `H doctor` is all `ok`, and `.dev.vars` holds a real OpenAI key.
- Note the starting count: `H sql --label usage-before "SELECT kind, count(*) FROM usage GROUP BY kind"`.

- **Conch.** Run `H drive --label chat-tool-conch "ask the magic conch: is water wet?"`. The reply starts with `> is water wet?`, its next line is the answer, and it ends with `-# used /conch`. Spans show `openai.decision` and `/conch outcome=ok` with `use: covered`.
- **Caption.** Run `H drive --label chat-tool-caption --file .claude/skills/verify-wasabi-bot/fixtures/green-circle.png "caption this image"`. The driver's transcript line shows `[files: green-circle.png image/png]`. Wasabi's reply is a one-line caption and `-# used /caption`.
- **Imagine.** Run `H drive --label chat-tool-imagine --timeout 240 "use imagine to draw a wasabi root wearing sunglasses"`. Wasabi's reply shows `[files: … image/…]` and `-# used /imagine`.
- **Edit.** Run `H drive --label chat-tool-edit --timeout 240 --file .claude/skills/verify-wasabi-bot/fixtures/green-circle.png "use edit to make this image blue"`. Wasabi's reply shows an image file and `-# used /edit`.
- **Usage counted.** Run `H sql --label usage-after "SELECT kind, count(*) FROM usage GROUP BY kind"`. `text` rose by exactly the number of chat replies, and `image` did not rise, because tools are covered by the chat Use.

## Gotchas

- Every run costs real OpenAI credit. Image generation costs the most, so run `chat-tool-imagine` and `chat-tool-edit` only when image code changed.
- When the model skips the tool, the `-# used /…` footer is missing. Report that as a failure. Don't accept a model-written answer in its place.
- `chat` spans show `image: true` when _any_ recent message in history has an image, which is common in `#general`. Use the driver's `[files: …]` line to prove which image was sent.
- A safety-filter block replies `OpenAI's safety filter blocked that…`. Report it and pick a blander prompt.
