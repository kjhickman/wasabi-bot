import type { CallOptions, Decision, ModelResponse, OpenAIClient } from '../../src/openai.ts';

type Operation = keyof OpenAIClient;
type Handler<K extends Operation> = (
  body: Parameters<OpenAIClient[K]>[0],
  options: CallOptions,
) => Awaited<ReturnType<OpenAIClient[K]>> | ReturnType<OpenAIClient[K]>;
type Handlers = { [K in Operation]: Handler<K> };

export interface Call {
  operation: Operation;
  body: unknown;
}

export function textResponse(text: string) {
  return {
    object: 'response',
    status: 'completed',
    output_text: text,
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
  } as unknown as ModelResponse;
}

export function choice(answer: string): Decision {
  return { answers: [{ type: 'choice', name: 'answer', choice: answer }] } as unknown as Decision;
}

const defaults: Handlers = {
  respond: () => textResponse('Hello!'),
  decide: () => choice('yes'),
  generateImage: () => new TextEncoder().encode('image'),
  editImage: () => new TextEncoder().encode('edited image'),
};

// An in-memory model provider that records each call and answers from its handlers.
export function fakeOpenAI(handlers: Partial<Handlers> = {}) {
  const calls: Call[] = [];
  const operation = (name: Operation) => (body: unknown, options: CallOptions) => {
    // A copy, since callers like the Chat Reply keep adding to the input they sent.
    calls.push({ operation: name, body: structuredClone(body) });
    const handler = (handlers[name] ?? defaults[name]) as (
      body: unknown,
      options: CallOptions,
    ) => unknown;
    return abortable(options.signal, async () => handler(body, options));
  };
  const client = {
    respond: operation('respond'),
    decide: operation('decide'),
    generateImage: operation('generateImage'),
    editImage: operation('editImage'),
  } as OpenAIClient;
  return Object.assign(client, { calls });
}

function abortable<T>(signal: AbortSignal, run: () => Promise<T>) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    run()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}
