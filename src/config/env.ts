import 'dotenv/config';
import { parseBotEnv, type BotEnv } from './bot-env.js';

export type Env = BotEnv;

export const env: Env = parseBotEnv(process.env);
