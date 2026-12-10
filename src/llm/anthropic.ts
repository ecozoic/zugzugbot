import Anthropic from '@anthropic-ai/sdk';
import { parseAnthropicEnv } from '../config/anthropic-env.js';

const MODEL = 'claude-sonnet-4-6';
const MAX_TOKENS = 1024; // ~750 words; comfortably fits in Discord's 2000-char limit

/**
 * Parse-comparison analysis (plan 5d 2.6). Picked over claude-sonnet-5-5
 * on Celna's log: better at separating kill-time dilution from
 * execution, at ~$0.12 vs ~$0.09 per run.
 */
export const ANALYSIS_MODEL = 'claude-opus-5-5';
// Thinking tokens count against max_tokens on current models, so this is
// well above the ~4k of visible output. Below the SDK's non-streaming cap.
export const ANALYSIS_MAX_TOKENS = 16_000;

// Built on first call so importing this module (e.g. a `--no-llm` CLI
// run) doesn't require ANTHROPIC_API_KEY.
let client: Anthropic | null = null;
function getClient(): Anthropic {
  client ??= new Anthropic({
    apiKey: parseAnthropicEnv(process.env).ANTHROPIC_API_KEY,
  });
  return client;
}

export interface CompleteOptions {
  model?: string;
  maxTokens?: number;
}

export interface Completion {
  text: string;
  model: string;
  stopReason: string | null;
  inputTokens: number;
  outputTokens: number;
}

export async function complete(
  systemPrompt: string,
  userPrompt: string,
  options: CompleteOptions = {},
): Promise<string> {
  return (await completeWithUsage(systemPrompt, userPrompt, options)).text;
}

export async function completeWithUsage(
  systemPrompt: string,
  userPrompt: string,
  options: CompleteOptions = {},
): Promise<Completion> {
  const response = await getClient().messages.create({
    model: options.model ?? MODEL,
    max_tokens: options.maxTokens ?? MAX_TOKENS,
    system: systemPrompt,
    messages: [{ role: 'user', content: userPrompt }],
  });

  if (response.stop_reason === 'refusal') {
    throw new Error(`Anthropic declined the request (model ${response.model})`);
  }
  // Models with thinking on put thinking blocks before the text.
  const text = response.content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('');
  if (text === '') {
    throw new Error(
      `Anthropic returned no text content (stop_reason ${response.stop_reason ?? 'null'})`,
    );
  }
  return {
    text,
    model: response.model,
    stopReason: response.stop_reason,
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
  };
}
