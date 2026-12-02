import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { createOpenAI, ModerationBlockedError, type OpenAIClient } from '../src/openai.ts';
import { spans } from './fixtures/cloudflare-workers.ts';

const fetchMock = vi.fn<typeof fetch>();
const signal = new AbortController().signal;
let openai: OpenAIClient;
let answer: () => Response;

function requests() {
  return fetchMock.mock.calls.filter(([url]) => String(url) !== 'data:,');
}

function sentBody() {
  return JSON.parse(requests()[0]![1]!.body as string);
}

beforeEach(() => {
  spans.length = 0;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => answer());
  vi.stubGlobal('fetch', fetchMock);
  openai = createOpenAI({ OPENAI_API_KEY: 'test-key' })!;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('createOpenAI', () => {
  it.each([{}, { OPENAI_API_KEY: '' }])('has no client without an API key: %j', (env) => {
    expect(createOpenAI(env)).toBeUndefined();
  });
});

describe('respond', () => {
  it('asks the text model and traces the response, with the status it ended in', async () => {
    answer = () =>
      Response.json({
        object: 'response',
        status: 'incomplete',
        output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hi' }] },
        ],
        usage: {
          input_tokens: 12,
          output_tokens: 3,
          output_tokens_details: { reasoning_tokens: 1 },
        },
      });

    const response = await openai.respond({ input: 'Hello' }, { signal });

    expect(response.output_text).toBe('Hi');
    expect(sentBody()).toEqual({ model: 'gpt-6.1-terra', input: 'Hello' });
    expect(spans.map(({ name, attributes }) => ({ name, attributes }))).toEqual([
      {
        name: 'openai.response',
        attributes: {
          model: 'gpt-6.1-terra',
          status: 'incomplete',
          inputTokens: 12,
          outputTokens: 3,
          reasoningTokens: 1,
        },
      },
    ]);
  });
});

describe('respond with a prompt cache key', () => {
  it('forwards the key and traces the input tokens the prompt cache served', async () => {
    answer = () =>
      Response.json({
        object: 'response',
        status: 'completed',
        output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hi' }] },
        ],
        usage: {
          input_tokens: 2_000,
          input_tokens_details: { cached_tokens: 1_920 },
          output_tokens: 3,
          output_tokens_details: { reasoning_tokens: 0 },
        },
      });

    await openai.respond({ input: 'Hello', prompt_cache_key: 'chat:42' }, { signal });

    expect(sentBody()).toEqual({
      model: 'gpt-6.1-terra',
      input: 'Hello',
      prompt_cache_key: 'chat:42',
    });
    expect(spans.map(({ name, attributes }) => ({ name, attributes }))).toEqual([
      {
        name: 'openai.response',
        attributes: {
          model: 'gpt-6.1-terra',
          status: 'completed',
          inputTokens: 2_000,
          cachedTokens: 1_920,
          outputTokens: 3,
          reasoningTokens: 0,
        },
      },
    ]);
  });
});

describe('decide', () => {
  it('traces the input tokens the prompt cache served on a decision', async () => {
    answer = () =>
      Response.json({
        model: 'gpt-6-luna',
        answers: [{ type: 'choice', name: 'answer', choice: 'yes' }],
        usage: {
          input_tokens: 20,
          input_tokens_details: { cached_tokens: 16 },
          output_tokens: 1,
          output_tokens_details: { reasoning_tokens: 0 },
        },
      });

    await openai.decide(
      { input: 'Is the sky blue?', questions: [{ type: 'predicate', instructions: 'Is it?' }] },
      { signal },
    );

    expect(spans.map(({ name, attributes }) => ({ name, attributes }))).toEqual([
      {
        name: 'openai.decision',
        attributes: {
          model: 'gpt-6-luna',
          status: 'completed',
          inputTokens: 20,
          cachedTokens: 16,
          outputTokens: 1,
          reasoningTokens: 0,
        },
      },
    ]);
  });

  it('asks the decision model and traces the decision', async () => {
    answer = () =>
      Response.json({
        model: 'gpt-6-luna',
        answers: [{ type: 'choice', name: 'answer', choice: 'yes' }],
        usage: {
          input_tokens: 20,
          output_tokens: 1,
          output_tokens_details: { reasoning_tokens: 0 },
        },
      });

    const decision = await openai.decide(
      { input: 'Is the sky blue?', questions: [{ type: 'predicate', instructions: 'Is it?' }] },
      { signal },
    );

    expect(decision.answers).toEqual([{ type: 'choice', name: 'answer', choice: 'yes' }]);
    expect(sentBody()).toEqual({
      model: 'gpt-6-luna',
      input: 'Is the sky blue?',
      questions: [{ type: 'predicate', instructions: 'Is it?' }],
    });
    expect(spans.map(({ name, attributes }) => ({ name, attributes }))).toEqual([
      {
        name: 'openai.decision',
        attributes: {
          model: 'gpt-6-luna',
          status: 'completed',
          inputTokens: 20,
          outputTokens: 1,
          reasoningTokens: 0,
        },
      },
    ]);
  });
});

describe('generateImage', () => {
  it('asks the image model and returns the decoded image', async () => {
    answer = () =>
      Response.json({
        created: 0,
        data: [{ b64_json: btoa('png bytes') }],
        usage: { input_tokens: 9, output_tokens: 1_000, total_tokens: 1_009 },
      });

    const image = await openai.generateImage({ prompt: 'a frog' }, { signal });

    expect(new TextDecoder().decode(image)).toBe('png bytes');
    expect(sentBody()).toEqual({ model: 'gpt-image-2.5-flare', prompt: 'a frog' });
    expect(spans.map(({ name, attributes }) => ({ name, attributes }))).toEqual([
      {
        name: 'openai.image.generate',
        attributes: {
          model: 'gpt-image-2.5-flare',
          status: 'completed',
          inputTokens: 9,
          outputTokens: 1_000,
        },
      },
    ]);
  });

  it('decodes every byte value of the image intact', async () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, byte) => byte);
    answer = () =>
      Response.json({
        created: 0,
        data: [{ b64_json: btoa(String.fromCharCode(...bytes)) }],
        usage: { input_tokens: 9, output_tokens: 1_000, total_tokens: 1_009 },
      });

    const image = await openai.generateImage({ prompt: 'a frog' }, { signal });

    expect([...image]).toEqual([...bytes]);
  });

  it.each([
    { created: 0, data: [] },
    { created: 0, data: [{ url: 'https://example.com/a.png' }] },
  ])('rejects, and traces an error, when no image comes back: %j', async (body) => {
    answer = () =>
      Response.json({ ...body, usage: { input_tokens: 9, output_tokens: 0, total_tokens: 9 } });

    await expect(openai.generateImage({ prompt: 'a frog' }, { signal })).rejects.toThrow(
      'OpenAI returned no image',
    );
    expect(spans.map(({ attributes }) => attributes)).toEqual([
      { model: 'gpt-image-2.5-flare', status: 'error', inputTokens: 9, outputTokens: 0 },
    ]);
  });
});

describe('editImage', () => {
  it('sends the image to the image model and returns the decoded result', async () => {
    answer = () =>
      Response.json({
        created: 0,
        data: [{ b64_json: btoa('edited') }],
        usage: { input_tokens: 300, output_tokens: 1_000, total_tokens: 1_300 },
      });
    const cat = new File([new Uint8Array([137, 80, 78, 71])], 'cat.png', { type: 'image/png' });

    const image = await openai.editImage({ image: cat, prompt: 'add a hat' }, { signal });

    expect(new TextDecoder().decode(image)).toBe('edited');
    const [input, init] = requests()[0]!;
    const form = await new Request(input, init).formData();
    expect(form.get('model')).toBe('gpt-image-2.5-flare');
    expect(form.get('prompt')).toBe('add a hat');
    expect((form.get('image') as File).name).toBe('cat.png');
    expect(spans.map(({ name, attributes }) => ({ name, attributes }))).toEqual([
      {
        name: 'openai.image.edit',
        attributes: {
          model: 'gpt-image-2.5-flare',
          status: 'completed',
          inputTokens: 300,
          outputTokens: 1_000,
        },
      },
    ]);
  });
});

describe.each<[string, (signal: AbortSignal) => Promise<unknown>]>([
  ['respond', (signal) => openai.respond({ input: 'Hello' }, { signal })],
  ['decide', (signal) => openai.decide({ input: 'Hi?', questions: [] }, { signal })],
  ['generateImage', (signal) => openai.generateImage({ prompt: 'a frog' }, { signal })],
  [
    'editImage',
    (signal) => openai.editImage({ image: new File(['png'], 'a.png'), prompt: 'hat' }, { signal }),
  ],
])('%s', (_, call) => {
  it('rejects a moderation block with its own error', async () => {
    answer = () =>
      Response.json(
        {
          error: { message: 'Blocked', type: 'invalid_request_error', code: 'moderation_blocked' },
        },
        { status: 400 },
      );

    await expect(call(signal)).rejects.toBeInstanceOf(ModerationBlockedError);
  });

  it('traces a failed call with an error status', async () => {
    answer = () =>
      Response.json(
        { error: { message: 'Bad request', type: 'invalid_request_error' } },
        { status: 400 },
      );

    await expect(call(signal)).rejects.toThrow('Bad request');
    expect(spans.map(({ attributes }) => attributes)).toEqual([
      { model: expect.any(String), status: 'error' },
    ]);
  });
});

describe('call options', () => {
  it.each([
    [0, 1],
    [1, 2],
  ])('retries a failed call %s times when asked', async (retries, requested) => {
    answer = () => new Response('Overloaded', { status: 500, headers: { 'retry-after-ms': '0' } });

    await expect(openai.respond({ input: 'Hello' }, { signal, retries })).rejects.toThrow();
    expect(requests()).toHaveLength(requested);
  });

  it('gives up on a call that outlasts its timeout', async () => {
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          const signal = init!.signal!;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );

    await expect(
      openai.respond({ input: 'Hello' }, { signal, timeoutMs: 10, retries: 0 }),
    ).rejects.toThrow('timed out');
    expect(requests()[0]![1]!.signal!.aborted).toBe(true);
  });
});
