/**
 * Something wrong with what the user asked for (bad URL, unknown player,
 * trash fight, no rankings), as opposed to a failure of ours. `kind`
 * lets `/zzparse` pick a friendly message without matching on text; the
 * message itself stays what the CLI prints.
 */
export type ParseInputErrorKind =
  | 'bad-url'
  | 'report-not-found'
  | 'fight-not-found'
  | 'no-kills'
  | 'trash-fight'
  | 'player-not-found'
  | 'unknown-spec'
  | 'no-rankings';

export class ParseInputError extends Error {
  readonly kind: ParseInputErrorKind;
  /** Players in the fight, for `player-not-found`. */
  readonly players: string[];

  constructor(kind: ParseInputErrorKind, message: string, players?: string[]) {
    super(message);
    this.name = 'ParseInputError';
    this.kind = kind;
    this.players = players ?? [];
  }
}

/** The Claude analysis call failed (API error, refusal, empty output). */
export class AnalysisError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AnalysisError';
  }
}
