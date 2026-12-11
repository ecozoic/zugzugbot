import 'dotenv/config';
import { z } from 'zod';

/**
 * The Blizzard Game Data API subset of the environment. Lives apart
 * from `env.ts` so the parse CLI can look up items and spells without
 * Discord/Voyage vars set (`env.ts` validates those at import time).
 */
export const blizzardEnvSchema = z.object({
  BLIZZARD_CLIENT_ID: z.string().min(1).optional(),
  BLIZZARD_CLIENT_SECRET: z.string().min(1).optional(),
});

export type BlizzardEnv = z.infer<typeof blizzardEnvSchema>;

export const blizzardEnv: BlizzardEnv = blizzardEnvSchema.parse(process.env);
