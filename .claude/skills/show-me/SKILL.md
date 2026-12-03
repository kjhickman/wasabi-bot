---
name: show-me
description: Show a code change visually in a pull request body with one small diagram GitHub renders, such as a diff of a call tree, a file tree, pseudocode, or a Mermaid diagram. Use when writing the `## What` section of a PR.
---

Show the change visually so a reviewer gets its shape in seconds. Skip the preamble and keep prose brief. Pick the smallest view that makes the key point clear.

Everything here renders in a GitHub PR body: fenced code, `diff` with red and green lines, and `mermaid`. Never write an HTML file or open a browser. Nothing outside the PR body reaches the reviewer.

- Show logic or an algorithm as pseudocode:

```text
on(save)
  if content is unchanged
    return cached result
  write new content
  return fresh result
```

- Show runtime control flow as a call tree:

```text
submitForm
  createSession
    persistPrompt
    launchAgent
  navigateToSession
```

- Show file responsibility or a broad refactor as a shallow file tree:

```text
src/
├── commands/       # parses user actions
├── sessions/       # owns session state
└── transport/      # sends API requests
```

- Show component interaction, control flow, or data flow with Mermaid:

```mermaid
sequenceDiagram
    participant User
    participant UI
    participant Daemon
    User->>UI: choose command
    UI->>Daemon: send expanded prompt
    Daemon-->>UI: stream result
```

- Use `diff` when the point is what changes and the surrounding shape already exists. Match the diff shape to the topic.

For a file-layout change:

```diff
 src/
 ├── commands/
+│   └── show-me.ts       # expands the slash command
 ├── sessions/
-└── transport.ts
+└── transport/
+    ├── client.ts
+    └── stream.ts
```

For a call-tree or call-stack change:

```diff
 submitForm
   createSession
     persistPrompt
+    expandSkillMention
     launchAgent
-  navigateToSession
+  navigateToSession
+    subscribeToEvents
```

For a state or control-flow change:

```diff
 on(save)
-  write content
+  if content is unchanged
+    return cached result
+  write new content
+  invalidate cache
```

- Show the whole block when most of it is new, or when omitted context would hide ownership or order:

```ts
function expandSkill(command: string): string {
  const skillName = command.slice(1);
  return `use the ${skillName} skill`;
}
```

### Guidance

Give each part of the change that a reviewer must see its own visual, like a new command and the test setup it needed. Usually that's one, and never more than three. Show a part rather than describing it in prose. Put each visual next to the sentence it supports, and keep the sentences to three in all.

Keep only the calls, files, commands, states, and boundaries a reviewer needs to judge the change. Use real names from the diff. A visual that repeats the diff line for line adds nothing, so show the shape around the change instead.
