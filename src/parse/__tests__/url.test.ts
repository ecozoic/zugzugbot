import { describe, expect, it } from 'vitest';
import { parseReportUrl } from '../url.js';

describe('parseReportUrl', () => {
  it('reads fight from the query string', () => {
    expect(
      parseReportUrl(
        'https://www.warcraftlogs.com/reports/VwnQy1WM7pAbKzg4?fight=1',
      ),
    ).toEqual({ code: 'VwnQy1WM7pAbKzg4', fightId: 1 });
  });

  it('reads fight from the hash, as the WCL UI writes it', () => {
    expect(
      parseReportUrl(
        'https://www.warcraftlogs.com/reports/AbC123xYz#fight=14&type=damage-done',
      ),
    ).toEqual({ code: 'AbC123xYz', fightId: 14 });
  });

  it('defaults to the last kill when fight is absent', () => {
    expect(
      parseReportUrl('https://www.warcraftlogs.com/reports/AbC123xYz'),
    ).toEqual({ code: 'AbC123xYz', fightId: 'last' });
    expect(
      parseReportUrl('https://www.warcraftlogs.com/reports/AbC123xYz/'),
    ).toEqual({ code: 'AbC123xYz', fightId: 'last' });
  });

  it('treats fight=last as the last kill', () => {
    expect(
      parseReportUrl(
        'https://www.warcraftlogs.com/reports/AbC123xYz?fight=last&type=damage-done',
      ),
    ).toEqual({ code: 'AbC123xYz', fightId: 'last' });
  });

  it('accepts bare and subdomain hosts', () => {
    expect(
      parseReportUrl('https://warcraftlogs.com/reports/AbC123xYz?fight=2')
        .fightId,
    ).toBe(2);
    expect(
      parseReportUrl('https://classic.warcraftlogs.com/reports/AbC123xYz').code,
    ).toBe('AbC123xYz');
  });

  it('rejects non-URLs and other hosts', () => {
    expect(() => parseReportUrl('VwnQy1WM7pAbKzg4')).toThrow(/valid URL/);
    expect(() =>
      parseReportUrl('https://evilwarcraftlogs.com/reports/AbC123xYz'),
    ).toThrow(/Warcraft Logs URL/);
  });

  it('rejects non-report paths', () => {
    expect(() =>
      parseReportUrl('https://www.warcraftlogs.com/character/us/x/y'),
    ).toThrow(/report URL/);
  });

  it('rejects a non-numeric fight', () => {
    expect(() =>
      parseReportUrl('https://www.warcraftlogs.com/reports/AbC123xYz?fight=1a'),
    ).toThrow(/fight must be a number/);
  });
});
