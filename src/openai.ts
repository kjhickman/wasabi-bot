import { tracing } from 'cloudflare:workers';
import OpenAI from 'openai';
import type { Decision, DecisionCreateParams } from 'openai/resources/decisions';
import type {
  ImageEditParamsNonStreaming,
  ImageGenerateParamsNonStreaming,
  ImagesResponse,
} from 'openai/resources/images';
import type { ResponseCreateParamsNonStreaming } from 'openai/resources/responses/responses';

export type { Decision } from 'openai/resources/decisions';
export type { FunctionTool, ResponseInputItem, Tool } from 'openai/resources/responses/responses';

const MODELS = {
  text: 'gpt-6.1-terra',
  decision: 'gpt-6-luna',
  image: 'gpt-image-2.5-flare',
} as const;

export const NOT_SET_UP = "That isn't set up yet.";

export class ModerationBlockedError extends Error {}

export interface CallOptions {
  signal: AbortSignal;
  timeoutMs?: number;
  retries?: number;
}

export type ModelResponse = OpenAI.Responses.Response;
export type RespondBody = Omit<ResponseCreateParamsNonStreaming, 'model'>;
export type DecideBody = Omit<DecisionCreateParams, 'model'>;
export type GenerateImageBody = Omit<ImageGenerateParamsNonStreaming, 'model'>;
export type EditImageBody = Omit<ImageEditParamsNonStreaming, 'model'>;

// The only way to reach the model provider. It picks the model for each operation.
export interface OpenAIClient {
  respond(body: RespondBody, options: CallOptions): Promise<ModelResponse>;
  decide(body: DecideBody, options: CallOptions): Promise<Decision>;
  generateImage(body: GenerateImageBody, options: CallOptions): Promise<Uint8Array>;
  editImage(body: EditImageBody, options: CallOptions): Promise<Uint8Array>;
}

export function createOpenAI({
  OPENAI_API_KEY: apiKey,
}: {
  OPENAI_API_KEY?: string | undefined;
}): OpenAIClient | undefined {
  if (!apiKey) return undefined;
  const client = new OpenAI({ apiKey });
  return {
    respond: (body, options) =>
      traced(
        'openai.response',
        MODELS.text,
        () => client.responses.create({ ...body, model: MODELS.text }, request(options)),
        (response) => textAttributes(response.status, response.usage),
      ),
    decide: (body, options) =>
      traced(
        'openai.decision',
        MODELS.decision,
        () => client.decisions.create({ ...body, model: MODELS.decision }, request(options)),
        (decision) => textAttributes('completed', decision.usage),
      ),
    generateImage: (body, options) =>
      traced(
        'openai.image.generate',
        MODELS.image,
        () => client.images.generate({ ...body, model: MODELS.image }, request(options)),
        imageAttributes,
      ).then(bytes),
    editImage: (body, options) =>
      traced(
        'openai.image.edit',
        MODELS.image,
        () => client.images.edit({ ...body, model: MODELS.image }, request(options)),
        imageAttributes,
      ).then(bytes),
  };
}

function request({ signal, timeoutMs, retries }: CallOptions) {
  return {
    signal,
    ...(timeoutMs !== undefined && { timeout: timeoutMs }),
    ...(retries !== undefined && { maxRetries: retries }),
  };
}

type Attributes = Record<string, string | number | undefined>;

function traced<T>(
  name: string,
  model: string,
  send: () => Promise<T>,
  attributes: (result: T) => Attributes,
) {
  return tracing.enterSpan(name, async (span) => {
    span.setAttribute('model', model);
    const result = await send().catch((error: unknown) => {
      if (error instanceof OpenAI.APIError && error.code === 'moderation_blocked') {
        throw new ModerationBlockedError(error.message, { cause: error });
      }
      throw error;
    });
    span.setAttributes(attributes(result));
    return result;
  });
}

function textAttributes(
  status: string | undefined,
  usage:
    | {
        input_tokens: number;
        output_tokens: number;
        output_tokens_details: { reasoning_tokens: number };
      }
    | undefined,
): Attributes {
  return {
    status,
    inputTokens: usage?.input_tokens,
    outputTokens: usage?.output_tokens,
    reasoningTokens: usage?.output_tokens_details.reasoning_tokens,
  };
}

function imageAttributes({ usage }: ImagesResponse): Attributes {
  return {
    status: 'completed',
    inputTokens: usage?.input_tokens,
    outputTokens: usage?.output_tokens,
  };
}

function bytes(images: ImagesResponse) {
  const base64 = images.data?.[0]?.b64_json;
  if (!base64) throw new Error('OpenAI returned no image');
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}
