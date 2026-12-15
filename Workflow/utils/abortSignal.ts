/**
 * Combines zero or more optional AbortSignals into a single AbortSignal.
 * Deduplicates identical signal references and avoids wrapping a single signal.
 */
export function combineAbortSignals(
  ...signals: Array<AbortSignal | undefined>
): AbortSignal | undefined {
  const unique: AbortSignal[] = [];
  for (const s of signals) {
    if (s && !unique.includes(s)) {
      unique.push(s);
    }
  }
  if (unique.length === 0) return undefined;
  if (unique.length === 1) return unique[0];
  return AbortSignal.any(unique);
}

export interface LinkedTimeoutSignal {
  signal: AbortSignal;
  timedOut: () => boolean;
  cleanup: () => void;
}

/**
 * Links an optional parent AbortSignal with a local timeout using AbortSignal.any().
 * Always call `cleanup()` in a `finally` block to clear the timer handle.
 */
export function createLinkedTimeoutSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number
): LinkedTimeoutSignal {
  const timeoutController = new AbortController();
  let didTimeOut = false;
  const timeoutId = setTimeout(() => {
    didTimeOut = true;
    timeoutController.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const signal = parentSignal
    ? AbortSignal.any([parentSignal, timeoutController.signal])
    : timeoutController.signal;

  return {
    signal,
    timedOut: () => didTimeOut,
    cleanup: () => clearTimeout(timeoutId),
  };
}
