import { getAccessToken } from './auth.js';

const BASE = 'https://us.api.blizzard.com';
const NAMESPACE_STATIC = 'static-us';
const LOCALE = 'en_US';
const RETRY_DELAY_MS = 1000;

let requestCount = 0;

/** HTTP requests made by `fetchStatic` in this process (retries included). */
export function blizzardRequestCount(): number {
  return requestCount;
}

export async function fetchStatic<T>(path: string): Promise<T> {
  const token = await getAccessToken();
  const sep = path.includes('?') ? '&' : '?';
  const url = `${BASE}${path}${sep}namespace=${NAMESPACE_STATIC}&locale=${LOCALE}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    requestCount++;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 429 && attempt === 0) {
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      continue;
    }
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Blizzard API ${res.status} on ${path}: ${body}`);
    }
    return (await res.json()) as T;
  }
  throw new Error(`Blizzard API rate-limited after retry on ${path}`);
}

/** Like `fetchStatic`, but a 404 (no such id, or not exposed) is `null`. */
export async function fetchStaticOrNull<T>(path: string): Promise<T | null> {
  try {
    return await fetchStatic<T>(path);
  } catch (err) {
    if (/Blizzard API 404\b/.test((err as Error).message)) return null;
    throw err;
  }
}
