import { existsSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { definePlugin, defineRule } from 'vite-plus/lint/plugins';

const root = join(import.meta.dirname, '..');
const baseline: Record<string, string[]> = JSON.parse(
  readFileSync(join(import.meta.dirname, 'comments-baseline.json'), 'utf8'),
);

for (const file of Object.keys(baseline)) {
  if (!existsSync(join(root, file))) {
    throw new Error(`lint/comments-baseline.json lists ${file}, which is gone. Delete its entry.`);
  }
}

const noComments = defineRule({
  meta: {
    messages: {
      comment:
        'Comments are banned. Make the code or a test name say it, or record the decision in docs/adr/ if it passes the bar in .agents/skills/domain-modeling/ADR-FORMAT.md. The delete-comment skill walks through it.',
      gone: 'This comment is gone, so delete it from lint/comments-baseline.json: "{{text}}"',
    },
  },
  create(context) {
    const file = relative(root, context.filename).split(sep).join('/');
    return {
      Program(program) {
        const allowed = [...(baseline[file] ?? [])];
        for (const comment of context.sourceCode.getAllComments()) {
          if (/^\s*(eslint|oxlint)-(disable|enable)/.test(comment.value)) {
            const line = comment.loc.start.line;
            throw new Error(
              `${file}:${line} turns lint off with a comment, and comments are banned.`,
            );
          }
          const index = allowed.indexOf(comment.value.trim());
          if (index === -1) context.report({ loc: comment.loc, messageId: 'comment' });
          else allowed.splice(index, 1);
        }
        for (const text of allowed) {
          context.report({ node: program, messageId: 'gone', data: { text } });
        }
      },
    };
  },
});

export default definePlugin({
  meta: { name: 'wasabi' },
  rules: { 'no-comments': noComments },
});
