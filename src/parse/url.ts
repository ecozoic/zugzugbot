import { ParseInputError } from './errors.js';

export interface ReportUrl {
  code: string;
  fightId: number | 'last';
}

const REPORT_PATH = /^\/reports\/([A-Za-z0-9]+)\/?$/;

/**
 * Parse a Warcraft Logs report URL into its report code and fight.
 *
 * WCL puts `fight=` in the query string on some links and in the hash
 * on others (`#fight=14&type=damage-done`, what the site's own UI
 * produces), so both are checked. A missing fight, or `fight=last`,
 * resolves to `'last'` (the caller picks the last kill).
 */
export function parseReportUrl(input: string): ReportUrl {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new ParseInputError('bad-url', `Not a valid URL: "${input}"`);
  }
  if (
    url.hostname !== 'warcraftlogs.com' &&
    !url.hostname.endsWith('.warcraftlogs.com')
  ) {
    throw new ParseInputError('bad-url', `Not a Warcraft Logs URL: "${input}"`);
  }
  const match = REPORT_PATH.exec(url.pathname);
  const code = match?.[1];
  if (!code) {
    throw new ParseInputError(
      'bad-url',

      `Expected a report URL like https://www.warcraftlogs.com/reports/<code>?fight=N, got "${input}"`,
    );
  }

  const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
  const rawFight = url.searchParams.get('fight') ?? hashParams.get('fight');
  if (rawFight === null || rawFight === '' || rawFight === 'last') {
    return { code, fightId: 'last' };
  }
  if (!/^\d+$/.test(rawFight)) {
    throw new ParseInputError(
      'bad-url',

      `fight must be a number or "last", got "${rawFight}" in "${input}"`,
    );
  }
  return { code, fightId: Number(rawFight) };
}
