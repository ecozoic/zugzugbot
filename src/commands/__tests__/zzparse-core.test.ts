import { describe, expect, it } from 'vitest';
import { AnalysisError, ParseInputError } from '../../parse/errors.js';
import {
  ATTACHMENT_NOTE,
  buildFinalContent,
  createProgressThrottle,
  DISCORD_MESSAGE_MAX,
  formatHeader,
  formatProgress,
  friendlyError,
  queuedMessage,
  rateLimitRefusal,
  replyPayload,
  reportFileName,
  TimeoutError,
  TOP_DEFAULT,
  TRUNCATION_NOTE,
  truncateAtBullet,
  validateOptions,
  withTimeout,
  type HeaderInfo,
} from '../zzparse-core.js';

const URL = 'https://www.warcraftlogs.com/reports/VwnQy1WM7pAbKzg4?fight=1';

describe('validateOptions', () => {
  const base = { report: URL, player: 'Celna', top: null, ilvlBracket: null };

  it('fills defaults and trims', () => {
    expect(
      validateOptions({ ...base, report: ` ${URL} `, player: ' Celna ' }),
    ).toEqual({
      ok: true,
      value: {
        url: URL,
        player: 'Celna',
        top: TOP_DEFAULT,
        ilvlBracket: false,
      },
    });
  });

  it('keeps top and ilvl_bracket', () => {
    const v = validateOptions({ ...base, top: 25, ilvlBracket: true });
    expect(v).toMatchObject({
      ok: true,
      value: { top: 25, ilvlBracket: true },
    });
  });

  it.each([4, 26, 7.5])('rejects top %s', (top) => {
    const v = validateOptions({ ...base, top });
    expect(v.ok).toBe(false);
  });

  it.each([
    'not a url',
    'https://www.wowhead.com/reports/abc',
    'https://www.warcraftlogs.com/character/eu/x',
    '',
  ])('rejects report %j', (report) => {
    const v = validateOptions({ ...base, report });
    expect(v).toMatchObject({ ok: false });
    if (!v.ok) expect(v.message).toMatch(/Warcraft Logs report link/);
  });

  it('rejects a blank or overlong player', () => {
    expect(validateOptions({ ...base, player: '  ' }).ok).toBe(false);
    expect(validateOptions({ ...base, player: 'x'.repeat(65) }).ok).toBe(false);
  });
});

describe('truncateAtBullet', () => {
  const summary = [
    'Gap: you 300k vs median 340k (-12%).',
    '',
    '- [execution] Cause one with numbers and some more words.',
    '- [build] Cause two, which is long enough to matter here.',
    '  continued line of cause two.',
    '- [kill time] Cause three.',
    '',
    "Caveat: logs can't show assignments.",
  ].join('\n');

  it('returns short text unchanged', () => {
    expect(truncateAtBullet(summary, 2000)).toBe(summary);
  });

  it('cuts between bullets, never inside one', () => {
    const max = summary.indexOf('- [kill time]') + TRUNCATION_NOTE.length;
    const out = truncateAtBullet(summary, max);
    expect(out.length).toBeLessThanOrEqual(max);
    expect(out).toContain('continued line of cause two.');
    expect(out).not.toContain('Cause three');
    expect(out.endsWith(TRUNCATION_NOTE)).toBe(true);
  });

  it('drops a bullet that would only partly fit', () => {
    const max = summary.indexOf('  continued') + TRUNCATION_NOTE.length;
    const out = truncateAtBullet(summary, max);
    expect(out).not.toContain('Cause two');
    expect(out).toContain('Cause one');
  });

  it('falls back to a word boundary when the first block is too long', () => {
    const long = 'word '.repeat(600).trim();
    const out = truncateAtBullet(long, 500);
    expect(out.length).toBeLessThanOrEqual(500);
    expect(out).toMatch(/word\n… _/);
  });
});

describe('buildFinalContent', () => {
  const header =
    '**Celna** · Shadow Priest (Voidweaver) · x · vs top 10 parses';

  it('keeps header, summary and attachment note within 2,000 chars', () => {
    const summary = Array.from(
      { length: 40 },
      (_, i) => `- [execution] cause ${i} ${'x'.repeat(60)}`,
    ).join('\n');
    const out = buildFinalContent(header, summary);
    expect(out.length).toBeLessThanOrEqual(DISCORD_MESSAGE_MAX);
    expect(out.startsWith(`${header}\n\n- [execution] cause 0`)).toBe(true);
    expect(out.endsWith(ATTACHMENT_NOTE)).toBe(true);
    expect(out).toContain(TRUNCATION_NOTE);
  });

  it('leaves a normal summary whole', () => {
    const out = buildFinalContent(header, 'Gap line.\n- cause');
    expect(out).toBe(`${header}\n\nGap line.\n- cause\n${ATTACHMENT_NOTE}`);
  });

  it('handles an empty summary', () => {
    expect(buildFinalContent(header, '')).toContain('no summary returned');
  });
});

describe('formatHeader', () => {
  const h: HeaderInfo = {
    player: 'Ultrazord',
    className: 'DeathKnight',
    specName: 'Blood',
    heroTree: "san'layn",
    bossName: "Nek'zali the Soulcoiler",
    difficulty: 4,
    kill: true,
    setLabel: 'same-tree',
    setSize: 10,
  };

  it('names player, spec, tree, boss, difficulty and the set', () => {
    expect(formatHeader(h)).toBe(
      "**Ultrazord** · Blood Death Knight (San'layn) · Nek'zali the Soulcoiler, Heroic kill · vs top 10 San'layn parses",
    );
  });

  it('labels small and mixed sets', () => {
    expect(
      formatHeader({ ...h, setLabel: 'small-sample', setSize: 3 }),
    ).toMatch(/vs 3 San'layn parses \(small sample\)$/);
    expect(
      formatHeader({ ...h, heroTree: null, setLabel: 'mixed', kill: false }),
    ).toBe(
      "**Ultrazord** · Blood Death Knight · Nek'zali the Soulcoiler, Heroic wipe · vs top 10 parses (mixed hero trees)",
    );
  });

  it('escapes markdown in names', () => {
    expect(formatHeader({ ...h, player: 'a_b*c' })).toMatch(
      /^\*\*a\\_b\\\*c\*\*/,
    );
  });
});

describe('formatProgress', () => {
  it('formats each stage', () => {
    expect(formatProgress({ stage: 'fetching-log' })).toBe('Fetching log…');
    expect(
      formatProgress({
        stage: 'finding-tops',
        player: 'Celna',
        className: 'Priest',
        specName: 'Shadow',
        heroTree: 'voidweaver',
        bossName: "Nek'zali the Soulcoiler",
        difficulty: 4,
        loaded: 3,
        wanted: 10,
      }),
    ).toBe(
      "Finding top Voidweaver Shadow Priest parses on Nek'zali the Soulcoiler (Heroic)… 3/10 loaded",
    );
    expect(formatProgress({ stage: 'game-data' })).toMatch(/Comparing/);
    expect(
      formatProgress({ stage: 'analyzing', model: 'claude-opus-5-5' }),
    ).toMatch(/^Analyzing…/);
  });

  it('queue position', () => {
    expect(queuedMessage(1)).toMatch(/^Queued: 1 run ahead/);
    expect(queuedMessage(3)).toMatch(/^Queued: 3 runs ahead/);
  });
});

describe('createProgressThrottle', () => {
  it('drops same-stage updates inside the interval, never a new stage', () => {
    let t = 0;
    const allow = createProgressThrottle(2000, () => t);
    expect(allow('fetching-log')).toBe(true);
    t = 100;
    expect(allow('finding-tops')).toBe(true);
    t = 500;
    expect(allow('finding-tops')).toBe(false);
    t = 2200;
    expect(allow('finding-tops')).toBe(true);
    t = 2300;
    expect(allow('analyzing')).toBe(true);
  });
});

describe('rateLimitRefusal', () => {
  const now = 1_700_000_000_000;

  it('allows a run with enough points left', () => {
    expect(
      rateLimitRefusal(
        { limitPerHour: 3600, pointsSpentThisHour: 1000, pointsResetIn: 600 },
        now,
      ),
    ).toBeNull();
  });

  it('refuses with the reset time when points are low', () => {
    const msg = rateLimitRefusal(
      { limitPerHour: 3600, pointsSpentThisHour: 3400.5, pointsResetIn: 900 },
      now,
    );
    expect(msg).toContain('199 of 3600 points left');
    expect(msg).toContain(`<t:${now / 1000 + 900}:R>`);
  });
});

describe('friendlyError', () => {
  const ctx = { player: 'Celna' };

  it('maps each input error kind without raw text', () => {
    const kinds = [
      'bad-url',
      'report-not-found',
      'fight-not-found',
      'no-kills',
      'trash-fight',
      'unknown-spec',
      'no-rankings',
    ] as const;
    for (const kind of kinds) {
      const msg = friendlyError(
        new ParseInputError(kind, 'SECRET detail'),
        ctx,
      );
      expect(msg).not.toContain('SECRET');
      expect(msg.length).toBeGreaterThan(10);
    }
    expect(friendlyError(new ParseInputError('trash-fight', 'x'), ctx)).toMatch(
      /trash/,
    );
  });

  it('lists the fight players, truncated', () => {
    const few = friendlyError(
      new ParseInputError('player-not-found', 'x', ['Biqqi', 'Celna_x']),
      { player: 'Nobody' },
    );
    expect(few).toBe(
      "Couldn't find **Nobody** in that fight. Players: Biqqi, Celna\\_x",
    );

    const many = Array.from({ length: 200 }, (_, i) => `Player${i}`);
    const msg = friendlyError(
      new ParseInputError('player-not-found', 'x', many),
      ctx,
    );
    expect(msg.length).toBeLessThan(1100);
    expect(msg).toMatch(/\(\+\d+ more\)$/);
  });

  it('maps rate limits, timeouts, analysis and WCL errors', () => {
    expect(
      friendlyError(new Error('Warcraft Logs API 429: slow down'), ctx),
    ).toMatch(/rate-limiting/);
    expect(
      friendlyError(
        new Error('Warcraft Logs API rate-limited after retry'),
        ctx,
      ),
    ).toMatch(/rate-limiting/);
    expect(
      friendlyError(new TimeoutError(), { ...ctx, timeoutMs: 12 * 60_000 }),
    ).toMatch(/longer than 12 minutes/);
    expect(
      friendlyError(new AnalysisError('Analysis failed: 529 overloaded'), ctx),
    ).toMatch(/AI analysis failed/);
    const wcl = friendlyError(
      new Error('Warcraft Logs API 500: <html>stack</html>'),
      ctx,
    );
    expect(wcl).toMatch(/Warcraft Logs returned an error/);
    expect(wcl).not.toContain('html');
  });

  it('falls back to a generic message', () => {
    const msg = friendlyError(new Error('ENOENT /app/secret/path'), ctx);
    expect(msg).toMatch(/Something went wrong/);
    expect(msg).not.toContain('ENOENT');
    expect(friendlyError('not an error', ctx)).toMatch(/Something went wrong/);
  });
});

describe('replyPayload', () => {
  it('always disables mentions, with or without files', () => {
    const text = '@everyone <@&123> <@456> hi';
    expect(replyPayload(text)).toEqual({
      content: text,
      allowedMentions: { parse: [] },
    });
    expect(replyPayload(text, ['file'])).toEqual({
      content: text,
      allowedMentions: { parse: [] },
      files: ['file'],
    });
  });
});

describe('reportFileName', () => {
  it('is ASCII-safe', () => {
    expect(reportFileName('Razukó', 'VwnQy1WM7pAbKzg4', 1)).toBe(
      'zzparse-Razuko-VwnQy1WM7pAbKzg4-1.md',
    );
    expect(reportFileName('지하돌격자', 'abc', 2)).toBe(
      'zzparse-player-abc-2.md',
    );
  });
});

describe('withTimeout', () => {
  it('passes through a result in time', async () => {
    expect(await withTimeout(Promise.resolve(5), 50)).toBe(5);
  });

  it('rejects with TimeoutError when too slow', async () => {
    const slow = new Promise((r) => setTimeout(r, 200));
    await expect(withTimeout(slow, 10)).rejects.toBeInstanceOf(TimeoutError);
  });

  it('passes through a rejection', async () => {
    await expect(
      withTimeout(Promise.reject(new Error('nope')), 50),
    ).rejects.toThrow('nope');
  });
});
