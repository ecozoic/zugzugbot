import { z } from 'zod';
import { anthropicEnvSchema } from './anthropic-env.js';
import { blizzardEnvSchema } from './blizzard-env.js';
import { wclEnvSchema } from './wcl-env.js';

/**
 * Everything the bot process needs. The WCL and Blizzard credentials
 * are optional for the CLI scripts (each script checks what it uses) but
 * required here: `/zzparse` calls both APIs, and a missing key should
 * stop the bot at boot, not fail the first user's run.
 */
export const botEnvSchema = wclEnvSchema
  .merge(anthropicEnvSchema)
  .merge(blizzardEnvSchema)
  .extend({
    BOT_TOKEN: z.string().min(1),
    DISCORD_CLIENT_ID: z.string().min(1),
    DISCORD_GUILD_ID: z.string().optional(), // dev: register guild-scoped commands for instant updates
    CHANNEL_GAME_MAP: z.string().optional(), // JSON; parsed in channels.ts
    VOYAGE_API_KEY: z.string().min(1).startsWith('pa-'),
    WCL_CLIENT_ID: z.string().min(1),
    WCL_CLIENT_SECRET: z.string().min(1),
    BLIZZARD_CLIENT_ID: z.string().min(1),
    BLIZZARD_CLIENT_SECRET: z.string().min(1),
  });

export type BotEnv = z.infer<typeof botEnvSchema>;

export function parseBotEnv(
  source: Record<string, string | undefined>,
): BotEnv {
  return botEnvSchema.parse(source);
}
