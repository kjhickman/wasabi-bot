import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  type APIApplicationCommandInteractionDataOption,
} from 'discord-api-types/v10';
import jsQR from 'jsqr';
import { PNG } from 'pngjs';
import { describe, expect, it } from 'vite-plus/test';
import { CommandError } from '../src/commands/command.ts';
import { qr } from '../src/commands/qr.ts';

function run(text?: string) {
  const options: APIApplicationCommandInteractionDataOption[] =
    text === undefined
      ? []
      : [{ type: ApplicationCommandOptionType.String, name: 'text', value: text }];
  return qr.execute({ id: '1', type: ApplicationCommandType.ChatInput, name: 'qr', options });
}

async function decode(file: File) {
  const png = PNG.sync.read(Buffer.from(await file.arrayBuffer()));
  return jsQR(new Uint8ClampedArray(png.data), png.width, png.height)?.data;
}

describe('/qr', () => {
  it('replies with a PNG QR code that scans back to the text, quoted above it', async () => {
    const { content, files = [] } = await run('https://example.com/?q=wasabi');

    expect(content).toBe('> https://example.com/?q=wasabi');
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ name: 'qr.png', type: 'image/png' });
    expect(await decode(files[0]!)).toBe('https://example.com/?q=wasabi');
  });

  it('keeps line breaks in the code but folds them in the quote', async () => {
    const { content, files = [] } = await run('line one\nline two');

    expect(content).toBe('> line one line two');
    expect(await decode(files[0]!)).toBe('line one\nline two');
  });

  it('encodes 1000 characters of plain text', async () => {
    const { files = [] } = await run('a'.repeat(1000));

    expect(await decode(files[0]!)).toBe('a'.repeat(1000));
  });

  it('rejects text too big for a QR code with a friendly error', async () => {
    await expect(run('🍣'.repeat(1000))).rejects.toThrow(
      new CommandError("That's too much to fit in a QR code. Try shorter text."),
    );
  });

  it.each([undefined, '   '])('asks for text when given %j', async (text) => {
    await expect(run(text)).rejects.toThrow(
      new CommandError('Give me some text or a link to put in the QR code.'),
    );
  });
});
