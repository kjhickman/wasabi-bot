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
        () => client.responses.create({ ...body, model: MODELS.text }, sdkOptions(options)),
        (response) => ({ status: response.status, ...textTokens(response.usage) }),
        (response) => response,
      ),
    decide: (body, options) =>
      traced(
        'openai.decision',
        MODELS.decision,
        () => client.decisions.create({ ...body, model: MODELS.decision }, sdkOptions(options)),
        (decision) => textTokens(decision.usage),
        (decision) => decision,
      ),
    generateImage: (body, options) =>
      traced(
        'openai.image.generate',
        MODELS.image,
        () => client.images.generate({ ...body, model: MODELS.image }, sdkOptions(options)),
        imageTokens,
        decodeImage,
      ),
    editImage: (body, options) =>
      traced(
        'openai.image.edit',
        MODELS.image,
        () => client.images.edit({ ...body, model: MODELS.image }, sdkOptions(options)),
        imageTokens,
        decodeImage,
      ),
  };
}

function sdkOptions({ signal, timeoutMs, retries }: CallOptions) {
  return {
    signal,
    ...(timeoutMs !== undefined && { timeout: timeoutMs }),
    ...(retries !== undefined && { maxRetries: retries }),
  };
}

type Attributes = Record<string, string | number | undefined>;

// Only a response says how it ended, so any other call that comes back has completed. A call
// that rejects, or whose result can't be used, has failed.
function traced<R, T>(
  name: string,
  model: string,
  send: () => Promise<R>,
  attributes: (response: R) => Attributes,
  result: (response: R) => T,
) {
  return tracing.enterSpan(name, async (span) => {
    span.setAttribute('model', model);
    try {
      const response = await send();
      span.setAttributes({ status: 'completed', ...attributes(response) });
      return result(response);
    } catch (error) {
      span.setAttribute('status', 'error');
      if (error instanceof OpenAI.APIError && error.code === 'moderation_blocked') {
        throw new ModerationBlockedError(error.message, { cause: error });
      }
      throw error;
    }
  });
}

function textTokens(
  usage:
    | {
        input_tokens: number;
        output_tokens: number;
        output_tokens_details: { reasoning_tokens: number };
      }
    | undefined,
): Attributes {
  return {
    inputTokens: usage?.input_tokens,
    outputTokens: usage?.output_tokens,
    reasoningTokens: usage?.output_tokens_details.reasoning_tokens,
  };
}

function imageTokens({ usage }: ImagesResponse): Attributes {
  return { inputTokens: usage?.input_tokens, outputTokens: usage?.output_tokens };
}

function decodeImage(images: ImagesResponse) {
  const base64 = images.data?.[0]?.b64_json;
  if (!base64) throw new Error('OpenAI returned no image');
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}
