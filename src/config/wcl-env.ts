import 'dotenv/config';
import { z } from 'zod';

// Blank lines in .env (`FOO=`) arrive as '' — treat them as unset so
// the default applies instead of coercing to 0 (which disables caching).
const optionalHours = (fallback: number) =>
  z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce.number().nonnegative().default(fallback),
  );

/**
 * The Warcraft Logs subset of the environment. Lives apart from
 * `env.ts` so CLI scripts that only talk to WCL (`npm run parse`,
 * `debug:wcl`, `sync:wcl:meta`) don't need Discord/Anthropic/Voyage
 * vars set — `env.ts` validates those eagerly at import time.
 */
export const wclEnvSchema = z.object({
  WCL_CLIENT_ID: z.string().min(1).optional(),
  WCL_CLIENT_SECRET: z.string().min(1).optional(),
  WCL_CACHE_TTL_PARSE_HOURS: optionalHours(720),
  WCL_CACHE_TTL_RANKINGS_HOURS: optionalHours(24),
});

export type WclEnv = z.infer<typeof wclEnvSchema>;

export function parseWclEnv(
  source: Record<string, string | undefined>,
): WclEnv {
  return wclEnvSchema.parse(source);
}

export const wclEnv: WclEnv = parseWclEnv(process.env);
