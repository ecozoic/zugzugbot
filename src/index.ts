import {
  Client,
  Events,
  GatewayIntentBits,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { env } from './config/env.js';
import * as zz from './commands/zz.js';
import * as zzparse from './commands/zzparse.js';

const commands: Record<
  string,
  (interaction: ChatInputCommandInteraction) => Promise<void>
> = {
  [zz.data.name]: (i) => zz.execute(i),
  [zzparse.data.name]: (i) => zzparse.execute(i),
};

// Replies echo user input and LLM output; no reply may ping anyone
// (@everyone, roles, users) unless a command opts in explicitly.
const client = new Client({
  intents: [GatewayIntentBits.Guilds],
  allowedMentions: { parse: [] },
});

client.once(Events.ClientReady, (c) => {
  console.log(`Ready! Logged in as ${c.user.tag}`);
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  const handler = commands[interaction.commandName];
  if (!handler) return;
  try {
    await handler(interaction);
  } catch (err) {
    console.error(`[/${interaction.commandName}] handler threw:`, err);
    try {
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(
          'Something went wrong. Try again in a sec.',
        );
      } else {
        await interaction.reply({
          content: 'Something went wrong. Try again in a sec.',
          ephemeral: true,
        });
      }
    } catch (replyErr) {
      console.error(
        `[/${interaction.commandName}] fallback reply failed:`,
        replyErr,
      );
    }
  }
});

await client.login(env.BOT_TOKEN);
