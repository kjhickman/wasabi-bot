import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  InteractionResponseType,
  type APIApplicationCommandInteractionDataOption,
  type APIAttachment,
  type APIChatInputApplicationCommandInteractionData,
} from 'discord-api-types/v10';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { CommandError } from '../src/commands/command.ts';
import { edit, imagine } from '../src/commands/image.ts';
import type { CommandEnv } from '../src/env.ts';
import { ModerationBlockedError } from '../src/openai.ts';
import { fakeOpenAI } from './fixtures/openai.ts';

const fetchMock = vi.fn<typeof fetch>();
const url = 'https://cdn.discordapp.com/ephemeral-attachments/1/700/cat.png';
const png = [137, 80, 78, 71];
const env = {} as CommandEnv;
const attachment = { id: '700', filename: 'cat.png', content_type: 'image/png', size: 4, url };
const imageOption: APIApplicationCommandInteractionDataOption = {
  type: ApplicationCommandOptionType.Attachment,
  name: 'image',
  value: '700',
};
const failure = new CommandError("I couldn't make that image. Try again.");

let download: () => Response;
let image: () => Uint8Array | Promise<Uint8Array>;
let openai: ReturnType<typeof fakeOpenAI>;

function prompt(value: string): APIApplicationCommandInteractionDataOption {
  return { type: ApplicationCommandOptionType.String, name: 'prompt', value };
}

function data(
  name: string,
  options: APIApplicationCommandInteractionDataOption[],
  attachments?: Record<string, Partial<APIAttachment>>,
) {
  return {
    id: '1',
    type: ApplicationCommandType.ChatInput,
    name,
    options,
    ...(attachments && { resolved: { attachments } }),
  } as APIChatInputApplicationCommandInteractionData;
}

function runImagine(options = [prompt('a frog in a hat')]) {
  return imagine.execute(data('imagine', options), {
    env,
    signal: new AbortController().signal,
    openai,
  });
}

function runEdit(
  options = [imageOption, prompt('give it a party hat')],
  attachments: Record<string, Partial<APIAttachment>> = { '700': attachment },
) {
  return edit.execute(data('edit', options, attachments), {
    env,
    signal: new AbortController().signal,
    openai,
  });
}

beforeEach(() => {
  download = () => new Response(new Uint8Array(png), { headers: { 'Content-Type': 'image/png' } });
  image = () => new TextEncoder().encode('new image');
  openai = fakeOpenAI({ generateImage: () => image(), editImage: () => image() });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input) =>
    String(input) === url ? download() : new Response(null, { status: 404 }),
  );
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function expectImage(response: Awaited<ReturnType<typeof runImagine>>, quote: string) {
  expect(response).toEqual({
    type: InteractionResponseType.ChannelMessageWithSource,
    data: { content: quote, allowed_mentions: { parse: [] } },
    files: [expect.any(File)],
  });
  const file = response.files![0]!;
  expect(file.name).toBe('image.png');
  expect(file.type).toBe('image/png');
  expect(await file.text()).toBe('new image');
}

describe('/imagine', () => {
  it('generates an image and posts it under the prompt without pinging anyone', async () => {
    const response = await runImagine([prompt('  a frog\n in a hat  ')]);

    await expectImage(response, '> a frog in a hat');
    expect(openai.calls).toEqual([
      {
        operation: 'generateImage',
        body: {
          size: 'auto',
          quality: 'medium',
          output_format: 'png',
          prompt: 'a frog\n in a hat',
        },
      },
    ]);
  });

  it.each([
    ['no prompt', []],
    ['a blank prompt', [prompt('   ')]],
  ])('asks for a description when given %s', async (_, options) => {
    await expect(runImagine(options)).rejects.toEqual(
      new CommandError('Describe the image you want.'),
    );
    expect(openai.calls).toEqual([]);
  });

  it('explains when the safety filter blocks the prompt', async () => {
    image = () => Promise.reject(new ModerationBlockedError('Blocked'));

    await expect(runImagine()).rejects.toEqual(
      new CommandError("OpenAI's safety filter blocked that. Try a different description."),
    );
  });

  it('apologizes when the image request fails', async () => {
    image = () => Promise.reject(new Error('OpenAI returned no image'));

    await expect(runImagine()).rejects.toEqual(failure);
    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Image command failed', input: 'a frog in a hat' }),
    );
  });
});

describe('/edit', () => {
  it('sends the downloaded image and prompt to OpenAI and posts the result', async () => {
    const response = await runEdit();

    await expectImage(response, '> give it a party hat');
    expect(openai.calls).toEqual([
      {
        operation: 'editImage',
        body: {
          size: 'auto',
          quality: 'medium',
          output_format: 'png',
          image: expect.any(File),
          prompt: 'give it a party hat',
        },
      },
    ]);
    const sent = openai.calls[0]!.body as { image: File };
    expect(sent.image.name).toBe('cat.png');
    expect([...new Uint8Array(await sent.image.arrayBuffer())]).toEqual(png);
  });

  it.each([
    ['no image', [prompt('add a hat')], {}],
    [
      'a GIF',
      [imageOption, prompt('add a hat')],
      { '700': { ...attachment, content_type: 'image/gif' } },
    ],
    [
      'a non-image file',
      [imageOption, prompt('add a hat')],
      { '700': { ...attachment, content_type: 'application/pdf' } },
    ],
  ])('rejects %s without downloading anything', async (_, options, attachments) => {
    await expect(runEdit(options, attachments)).rejects.toEqual(
      new CommandError('Upload a PNG, JPEG, or WebP image to edit.'),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects an image over 10 MB without downloading it', async () => {
    const big = { ...attachment, size: 10 * 1024 * 1024 + 1 };

    await expect(runEdit(undefined, { '700': big })).rejects.toEqual(
      new CommandError('That image is too big. Upload one under 10 MB.'),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks how to change the image when there is no prompt', async () => {
    await expect(runEdit([imageOption])).rejects.toEqual(
      new CommandError('Describe how to change the image.'),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('explains when the safety filter blocks the change', async () => {
    image = () => Promise.reject(new ModerationBlockedError('Blocked'));

    await expect(runEdit()).rejects.toEqual(
      new CommandError("OpenAI's safety filter blocked that. Try a different description."),
    );
  });

  it('apologizes without calling OpenAI when the download fails', async () => {
    download = () => new Response('Not found', { status: 404 });

    await expect(runEdit()).rejects.toEqual(failure);
    expect(openai.calls).toEqual([]);
  });
});
