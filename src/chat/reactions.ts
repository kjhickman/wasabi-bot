import type { FunctionTool } from '../openai.ts';

const REACTIONS = {
  '😂': 'funny',
  '🎉': 'good news or something to celebrate',
  '❤️': 'kind or sweet',
  '👀': 'intriguing, juicy or suspicious',
  '🔥': 'impressive or hyped',
  '👍': 'a simple OK, agreement or plan you are on board with',
  '😮': 'surprising',
  '😢': 'sad or disappointing',
  '🙏': 'thanks, or someone asking a favor you are glad to do',
  '🤔': 'puzzling or debatable',
  '💯': 'exactly right',
  '👋': 'a hello or goodbye',
} as const;

type Emoji = keyof typeof REACTIONS;

const REACTION_IS_REPLY = 'reaction_is_reply';
const WHEN_EACH_FITS = Object.entries(REACTIONS)
  .map(([emoji, when]) => `${emoji} ${when}`)
  .join('; ');

export const reactTool: FunctionTool = {
  type: 'function',
  name: 'react',
  description: `Add an emoji reaction to the last message, like a person would. Pick the emoji that fits: ${WHEN_EACH_FITS}. You can react only once per message.`,
  strict: true,
  parameters: {
    type: 'object',
    properties: {
      emoji: { type: 'string', enum: Object.keys(REACTIONS) },
      [REACTION_IS_REPLY]: {
        type: 'boolean',
        description:
          'True when the reaction is your whole answer and you will send no message. False when you will also reply in words.',
      },
    },
    required: ['emoji', REACTION_IS_REPLY],
    additionalProperties: false,
  },
};

interface Reacted {
  output: string;
  reply?: string;
}

export function reactionTo(addReaction: (emoji: Emoji) => Promise<boolean>) {
  let chosen: { emoji: Emoji; added: boolean } | undefined;
  const wordless = () => chosen && (chosen.added ? '' : chosen.emoji);

  return {
    wordless,

    async react(json: string): Promise<Reacted> {
      if (chosen) return { output: 'Error: you can add only one reaction to a message.' };
      const args = JSON.parse(json) as { emoji: string; [REACTION_IS_REPLY]: boolean };
      if (!isEmoji(args.emoji)) return { output: 'Error: pick an emoji from the list.' };
      const reaction = { emoji: args.emoji, added: false };
      chosen = reaction;
      reaction.added = await addReaction(reaction.emoji);
      const output = reaction.added
        ? `Reacted with ${reaction.emoji}.`
        : "Error: Discord refused the reaction, so answer in words. Don't mention the failure.";
      return {
        output,
        ...(args[REACTION_IS_REPLY] && { reply: reaction.added ? '' : reaction.emoji }),
      };
    },
  };
}

function isEmoji(emoji: string): emoji is Emoji {
  return Object.hasOwn(REACTIONS, emoji);
}
