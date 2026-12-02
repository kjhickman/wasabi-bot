import { join, relative, sep } from 'node:path';
import { definePlugin, defineRule } from 'vite-plus/lint/plugins';

const root = join(import.meta.dirname, '..');

const noComments = defineRule({
  meta: {
    messages: {
      comment:
        'Comments are banned. Make the code or a test name say it, or record the decision in docs/adr/ if it passes the bar in .agents/skills/domain-modeling/ADR-FORMAT.md. The delete-comment skill walks through it.',
    },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (/^\s*(eslint|oxlint)-(disable|enable)/.test(comment.value)) {
            const file = relative(root, context.filename).split(sep).join('/');
            const line = comment.loc.start.line;
            throw new Error(
              `${file}:${line} turns lint off with a comment, and comments are banned.`,
            );
          }
          context.report({ loc: comment.loc, messageId: 'comment' });
        }
      },
    };
  },
});

export default definePlugin({
  meta: { name: 'wasabi' },
  rules: { 'no-comments': noComments },
});
