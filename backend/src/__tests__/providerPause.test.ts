import { beforeEach, describe, expect, it } from 'vitest';
import { _resetProviderPauses, notePossiblePause, pauseFor, PAUSE_MS_BY_STATUS } from '../services/discovery/providerPause';

/**
 * Run 69059aa7: one search service answered 402 (payment required) to all
 * fifteen requests of the run. It is now left out after the first.
 */
const refused = (status: number) => Object.assign(new Error('refused'), { code: 'ERR_BAD_REQUEST', response: { status } });
const T0 = 1_800_000_000_000;

describe('pausing a search service that cannot serve the account', () => {
  beforeEach(() => _resetProviderPauses());

  it('leaves a service out for six hours after "payment required", then asks it again', () => {
    expect(pauseFor('parallel', T0)).toBeNull();
    const pause = notePossiblePause('parallel', refused(402), T0);
    expect(pause).toEqual({ until: T0 + 6 * 60 * 60 * 1000, httpStatus: 402 });
    expect(pauseFor('parallel', T0 + 1)).not.toBeNull();
    expect(pauseFor('parallel', T0 + PAUSE_MS_BY_STATUS[402] - 1)).not.toBeNull();
    expect(pauseFor('parallel', T0 + PAUSE_MS_BY_STATUS[402])).toBeNull();
    // Still refused when asked again: a new pause starts.
    expect(notePossiblePause('parallel', refused(402), T0 + PAUSE_MS_BY_STATUS[402])).not.toBeNull();
  });

  it('pauses for five minutes after "too many requests"', () => {
    expect(notePossiblePause('core', refused(429), T0)?.until).toBe(T0 + 5 * 60 * 1000);
  });

  it('does not pause for an ordinary failure, and pauses only the service that was refused', () => {
    expect(notePossiblePause('tavily', refused(500), T0)).toBeNull();
    expect(notePossiblePause('tavily', Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }), T0)).toBeNull();
    expect(notePossiblePause('tavily', { code: 'not_configured' }, T0)).toBeNull();
    notePossiblePause('parallel', refused(402), T0);
    expect(pauseFor('tavily', T0 + 1)).toBeNull();
  });

  it('reports the start of a pause once, not on every later refusal inside it', () => {
    expect(notePossiblePause('parallel', refused(402), T0)).not.toBeNull();
    expect(notePossiblePause('parallel', refused(402), T0 + 1000)).toBeNull();
  });
});
