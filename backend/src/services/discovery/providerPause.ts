/**
 * A search service that says it cannot serve this account right now is left
 * out of searches until a set time, then asked again.
 *
 * Run 69059aa7 (8 Dec 2026): one service answered every request of the run
 * with 402 (payment required), fifteen times. Each of those was a request sent
 * for nothing. A service that answers 402 is now left out for six hours, and
 * one that answers 429 (too many requests) for five minutes. When the time is
 * up the next search asks it again, so a service comes back by itself once its
 * account has credit, with no setting to change.
 *
 * The record is per server process. A restart forgets it and the service is
 * asked once more.
 */
import { safeFailureRecord } from './providers/providerHttp';

/** How long each kind of refusal keeps a service out, in milliseconds. */
export const PAUSE_MS_BY_STATUS: Readonly<Record<number, number>> = {
  402: 6 * 60 * 60 * 1000,
  429: 5 * 60 * 1000,
};

interface Pause {
  until: number;
  httpStatus: number;
}

const paused = new Map<string, Pause>();

/**
 * Notes a failure. Returns the pause it started, or null when the failure is
 * not one that pauses a service or the service is already paused.
 */
export function notePossiblePause(provider: string, failure: unknown, now: number = Date.now()): Pause | null {
  const status = safeFailureRecord(failure).http_status;
  const length = status === undefined ? undefined : PAUSE_MS_BY_STATUS[status];
  if (status === undefined || length === undefined) return null;
  const current = paused.get(provider);
  if (current && current.until > now) return null;
  const pause = { until: now + length, httpStatus: status };
  paused.set(provider, pause);
  return pause;
}

/** The pause a service is under now, or null. A pause whose time is up is forgotten. */
export function pauseFor(provider: string, now: number = Date.now()): Pause | null {
  const pause = paused.get(provider);
  if (!pause) return null;
  if (pause.until <= now) {
    paused.delete(provider);
    return null;
  }
  return pause;
}

/** For tests. */
export function _resetProviderPauses(): void {
  paused.clear();
}
