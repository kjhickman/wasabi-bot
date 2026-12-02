import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  type APIApplicationCommandInteractionDataOption,
  type APIAttachment,
  type APIChatInputApplicationCommandInteractionData,
} from 'discord-api-types/v10';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { caption } from '../src/commands/caption.ts';
import { CommandError } from '../src/commands/command.ts';
import type { CommandEnv } from '../src/env.ts';
import type { ModelResponse } from '../src/openai.ts';
import { fakeOpenAI, textResponse } from './fixtures/openai.ts';

const fetchMock = vi.fn<typeof fetch>();
const url = 'https://cdn.discordapp.com/ephemeral-attachments/1/700/cat.png';
const png = [137, 80, 78, 71];
const inlinePng = 'data:image/png;base64,iVBORw==';
const imageOption: APIApplicationCommandInteractionDataOption = {
  type: ApplicationCommandOptionType.Attachment,
  name: 'image',
  value: '700',
};
const attachment = { id: '700', filename: 'cat.png', content_type: 'image/png', size: 4, url };
const failure = new CommandError("I couldn't think of a caption. Try again.");

let download: () => Response;
let respond: () => ModelResponse | Promise<ModelResponse>;
let openai: ReturnType<typeof fakeOpenAI>;

function run(
  options: APIApplicationCommandInteractionDataOption[] | null = [imageOption],
  attachments: Record<string, Partial<APIAttachment>> | null = { '700': attachment },
  {
    signal = new AbortController().signal,
    inChat = false,
  }: { signal?: AbortSignal; inChat?: boolean } = {},
) {
  const data = {
    id: '1',
    type: ApplicationCommandType.ChatInput,
    name: 'caption',
    ...(options && { options }),
    ...(attachments && { resolved: { attachments } }),
  } as APIChatInputApplicationCommandInteractionData;
  return caption.execute(data, { env: {} as CommandEnv, signal, openai, inChat });
}

beforeEach(() => {
  download = () => new Response(new Uint8Array(png), { headers: { 'Content-Type': 'image/png' } });
  respond = () => textResponse('Hey!');
  openai = fakeOpenAI({ respond: () => respond() });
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

describe('/caption', () => {
  it('captions the image inline, re-posting the downloaded copy since slash command uploads are temporary', async () => {
    respond = () => textResponse('  When the code works on the first try  ');

    const response = await run();

    expect(response).toEqual({
      content: 'When the code works on the first try',
      files: [expect.any(File)],
    });
    const file = response.files![0]!;
    expect(file.name).toBe('cat.png');
    expect(file.type).toBe('image/png');
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual(png);
    expect(openai.calls).toEqual([
      {
        operation: 'respond',
        body: expect.objectContaining({
          input: [
            {
              role: 'user',
              content: [{ type: 'input_image', image_url: inlinePng, detail: 'auto' }],
            },
          ],
          reasoning: { effort: 'none' },
        }),
      },
    ]);
  });

  it('captions the image inline from a chat reply without attaching it', async () => {
    respond = () => textResponse('Me when the build passes');

    const response = await run(undefined, undefined, { inChat: true });

    expect(response).toEqual({ content: 'Me when the build passes', files: [] });
    expect(openai.calls).toEqual([
      {
        operation: 'respond',
        body: expect.objectContaining({
          input: [
            {
              role: 'user',
              content: [{ type: 'input_image', image_url: inlinePng, detail: 'auto' }],
            },
          ],
        }),
      },
    ]);
  });

  it('inlines a large image byte for byte', async () => {
    const bytes = Uint8Array.from({ length: 200_000 }, (_, index) => index % 256);
    download = () => new Response(bytes, { headers: { 'Content-Type': 'image/png' } });

    await run(undefined, { '700': { ...attachment, size: bytes.length } });

    const [call] = openai.calls as { body: { input: { content: { image_url: string }[] }[] } }[];
    const imageUrl = call!.body.input[0]!.content[0]!.image_url;
    expect(imageUrl.startsWith('data:image/png;base64,')).toBe(true);
    const decoded = atob(imageUrl.slice('data:image/png;base64,'.length));
    expect(Uint8Array.from(decoded, (char) => char.charCodeAt(0))).toEqual(bytes);
  });

  it('keeps a long caption within Discord’s message limit', async () => {
    respond = () => textResponse('a'.repeat(2_500));

    const response = await run();

    expect(response.content).toHaveLength(2_000);
  });

  it.each([
    { name: 'no options', options: null, attachments: null },
    { name: 'no resolved attachments', options: [imageOption], attachments: null },
    { name: 'an unknown attachment', options: [imageOption], attachments: { '701': attachment } },
    {
      name: 'a non-attachment option',
      options: [{ type: ApplicationCommandOptionType.String, name: 'image', value: '700' }],
      attachments: { '700': attachment },
    },
    {
      name: 'a non-image file',
      options: [imageOption],
      attachments: { '700': { ...attachment, content_type: 'application/pdf' } },
    },
    {
      name: 'an unsupported image type',
      options: [imageOption],
      attachments: { '700': { ...attachment, content_type: 'image/svg+xml' } },
    },
    {
      name: 'a missing content type',
      options: [imageOption],
      attachments: { '700': { ...attachment, content_type: undefined } },
    },
  ] as {
    name: string;
    options: APIApplicationCommandInteractionDataOption[] | null;
    attachments: Record<string, Partial<APIAttachment>> | null;
  }[])('rejects $name without downloading it', async ({ options, attachments }) => {
    await expect(run(options, attachments)).rejects.toEqual(
      new CommandError('Upload a PNG, JPEG, WebP, or GIF image to caption.'),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(openai.calls).toEqual([]);
  });

  it('rejects an image too big to re-post without downloading it', async () => {
    const big = { ...attachment, size: 10 * 1024 * 1024 + 1 };

    await expect(run(undefined, { '700': big })).rejects.toEqual(
      new CommandError('That image is too big. Upload one under 10 MB.'),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(openai.calls).toEqual([]);
  });

  it.each([false, true])(
    'gives up without asking OpenAI when the image download fails (in chat: %s)',
    async (inChat) => {
      download = () => new Response('Not found', { status: 404 });

      await expect(run(undefined, undefined, { inChat })).rejects.toEqual(failure);
      expect(openai.calls).toEqual([]);
      expect(console.error).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: 'Caption download failed',
          error: expect.objectContaining({ message: 'Attachment download failed: 404' }),
        }),
      );
    },
  );

  it.each([false, true])('handles a model provider error (in chat: %s)', async (inChat) => {
    respond = () => Promise.reject(new Error('Unauthorized'));

    await expect(run(undefined, undefined, { inChat })).rejects.toEqual(failure);
    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'Caption failed', error: expect.anything() }),
    );
  });

  it('handles an empty caption', async () => {
    respond = () => textResponse('   ');

    await expect(run()).rejects.toEqual(failure);
  });

  it('gives up when the caller deadline passes', async () => {
    const deadline = new AbortController();
    respond = () => new Promise(() => {});

    const reply = run(undefined, undefined, { signal: deadline.signal });
    await vi.waitFor(() => expect(openai.calls).toHaveLength(1));
    deadline.abort();

    await expect(reply).rejects.toEqual(failure);
    expect(openai.calls).toHaveLength(1);
  });

  it('gives up without asking OpenAI when the caller deadline passes during the download', async () => {
    const deadline = new AbortController();
    fetchMock.mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)),
        ),
    );

    const reply = run(undefined, undefined, { signal: deadline.signal });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    deadline.abort();

    await expect(reply).rejects.toEqual(failure);
    expect(openai.calls).toEqual([]);
  });
});
