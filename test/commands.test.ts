import { ApplicationCommandType } from 'discord-api-types/v10';
import { describe, expect, it } from 'vite-plus/test';
import { commands, messageCommands } from '../src/commands/index.ts';
import type { CommandEnv } from '../src/env.ts';

const env = {} as CommandEnv;
const signal = new AbortController().signal;
const command = (name: string) => commands.find((entry) => entry.definition.name === name);

describe('/help', () => {
  it('lists every slash and message command with its description', async () => {
    const help = command('help');
    if (!help || help.kind) throw new Error('/help should run without the model provider');
    const data = { id: '1', type: ApplicationCommandType.ChatInput, name: 'help' } as const;
    const { content } = await help.execute(data, { env, signal });

    for (const { definition } of commands) {
      expect(content).toContain(`\`/${definition.name}\`: ${definition.description}`);
    }
    for (const { definition, description } of messageCommands) {
      expect(content).toContain(`**${definition.name}**`);
      expect(content).toContain(description);
    }
  });
});

describe('deferred commands', () => {
  it.each(['imagine', 'edit'])(
    'defers /%s, since images take longer than Discord waits',
    (name) => {
      expect(command(name)?.deferred).toBe(true);
    },
  );
});
