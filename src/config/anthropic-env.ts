import 'dotenv/config';
import { z } from 'zod';

/**
 * The Anthropic subset of the environment. Lives apart from `env.ts`
 * (same split as `wcl-env.ts`) so CLI scripts that call Claude
 * (`npm run parse`) don't need Discord/Voyage vars set.
 */
export const anthropicEnvSchema = z.object({
  ANTHROPIC_API_KEY: z.string().min(1).startsWith('sk-ant-'),
});

export type AnthropicEnv = z.infer<typeof anthropicEnvSchema>;

export function parseAnthropicEnv(
  source: Record<string, string | undefined>,
): AnthropicEnv {
  return anthropicEnvSchema.parse(source);
}
