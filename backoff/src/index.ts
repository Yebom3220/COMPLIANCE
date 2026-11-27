/**
 * Copyright (c) 2026 stellar-compliance-kit
 * SPDX-License-Identifier: MIT
 */

export type JitterStrategy = 'half' | 'full' | 'none' | 'decorrelated';

export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
  jitter?: boolean;
  randomFn?: () => number;
  jitterStrategy?: JitterStrategy;
  jitterMin?: number;
  jitterMax?: number;
  /**
   * Previous (already-jittered) delay in ms, used by the `decorrelated`
   * strategy to derive the next delay. Defaults to `baseMs` when omitted.
   */
  prevDelayMs?: number;
}

export interface RetryWithBackoffOptions extends BackoffOptions {
  /** Total attempts before giving up, including the first. Defaults to 3. */
  maxAttempts?: number;
  /**
   * Total elapsed-time budget in milliseconds. Retrying stops when the next
   * delay would push elapsed time past this budget. Defaults to unbounded.
   */
  maxElapsedMs?: number;
  /** Predicate to decide if an error should trigger a retry. Defaults to () => true. */
  shouldRetry?: (err: unknown) => boolean;
  /** Injectable sleep function so callers or tests can avoid real delays. */
  sleepFn?: (ms: number) => Promise<void>;
  /** Optional AbortSignal to cancel pending sleep and abort retries. */
  signal?: AbortSignal;
  /**
   * Invoked before each retry sleep with the 0-based attempt index, the error
   * that triggered the retry, and the computed delay in milliseconds.
   */
  onRetry?: (info: { attempt: number; error: unknown; delayMs: number }) => void;
  /**
   * Optional hook to extract a server-provided Retry-After delay (in ms) from
   * an error, e.g. from an HTTP 429/503 `Retry-After` header. When it returns a
   * finite non-negative number, the larger of the computed backoff delay and
   * this value is used. Returning `undefined`/`null` leaves backoff unchanged.
   */
  getRetryAfterMs?: (err: unknown) => number | undefined | null;
}

export type RetryOptions = RetryWithBackoffOptions;

/**
 * Abort-aware sleep: resolves after `ms`, rejects with an `AbortError`
 * when `signal` aborts, and always clears its timer (no open handles).
 *
 * @example
 * ```ts
 * await sleep(100);
 *
 * const controller = new AbortController();
 * const pending = sleep(1000, { signal: controller.signal });
 * controller.abort();
 * await pending; // rejects with an AbortError
 * ```
 */
export function sleep(ms: number, options: { signal?: AbortSignal } = {}): Promise<void> {
  const { signal } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? createAbortError());
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      cleanup();
      reject(signal?.reason ?? createAbortError());
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Aborted', 'AbortError');
  }
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

function assertNonNegativeFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(
      `computeBackoffDelayMs: ${name} must be a non-negative finite number, received ${value}`,
    );
  }
}

// randomFn is injectable (defaulting to Math.random) so tests can assert an
// exact delay instead of a range, and so callers can disable jitter entirely
// for deterministic timing assertions.
/**
 * Computes the exponential backoff delay for a given 0-based attempt.
 *
 * @example
 * ```ts
 * computeBackoffDelayMs(0); // ~500ms (with default jitter)
 * computeBackoffDelayMs(3, { jitter: false }); // 4000
 * computeBackoffDelayMs(2, { baseMs: 100, jitter: false }); // 400
 * computeBackoffDelayMs(1, { jitterStrategy: 'full', randomFn: () => 0.5 }); // 500
 * ```
 */
export function computeBackoffDelayMs(attempt: number, options: BackoffOptions = {}): number {
  if (!Number.isFinite(attempt) || attempt < 0) {
    throw new RangeError(
      `computeBackoffDelayMs: attempt must be a non-negative finite number, received ${attempt}`,
    );
  }

  const baseMs = options.baseMs ?? 500;
  const maxMs = options.maxMs ?? 30000;
  const jitter = options.jitter ?? true;
  const randomFn = options.randomFn ?? Math.random;

  assertNonNegativeFinite('baseMs', baseMs);
  assertNonNegativeFinite('maxMs', maxMs);

  const defaultMin = options.jitterStrategy === 'full' ? 0 : 0.5;
  const defaultMax = 1;
  const min = options.jitterMin ?? defaultMin;
  const max = options.jitterMax ?? defaultMax;

  assertNonNegativeFinite('jitterMin', min);
  assertNonNegativeFinite('jitterMax', max);
  if (min > max) {
    throw new RangeError(
      `computeBackoffDelayMs: jitterMin (${min}) must not be greater than jitterMax (${max})`,
    );
  }

  if (!jitter || options.jitterStrategy === 'none') {
    return Math.min(maxMs, baseMs * 2 ** attempt);
  }

  // AWS-style decorrelated jitter: next delay is derived from the previous
  // delay rather than the attempt index, spreading retries out under
  // contention. Formula: min(maxMs, random(baseMs, prevDelay * 3)).
  if (options.jitterStrategy === 'decorrelated') {
    const prevDelayMs = options.prevDelayMs ?? baseMs;
    const upper = Math.max(baseMs, prevDelayMs * 3);
    const delay = baseMs + randomFn() * (upper - baseMs);
    return Math.min(maxMs, delay);
  }

  const uncapped = baseMs * 2 ** attempt;
  const capped = Math.min(maxMs, uncapped);

  const jitterFactor = min + randomFn() * (max - min);
  return capped * jitterFactor;
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(signal.reason ?? new Error('Aborted'));
    }
    const timer = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(signal.reason ?? new Error('Aborted'));
        },
        { once: true },
      );
    }
  });

/**
 * Generic retry loop that executes `fn` with exponential backoff on failure.
 *
 * @param fn Async function to execute. Receives the 0-based attempt index.
 * @param options Retry options controlling attempts, backoff, and retry filtering.
 * @returns Result of `fn` upon success.
 *
 * @example
 * ```ts
 * const data = await retryWithBackoff(
 *   async (attempt) => {
 *     const res = await fetch('https://example.com/api');
 *     if (!res.ok) throw new Error(`HTTP ${res.status}`);
 *     return res.json();
 *   },
 *   { maxAttempts: 5, baseMs: 200, shouldRetry: (err) => !(err instanceof TypeError) },
 * );
 * ```
 */
export async function retryWithBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryWithBackoffOptions = {},
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 3;
  if (maxAttempts < 1) {
    throw new RangeError(
      `retryWithBackoff: maxAttempts must be at least 1, received ${maxAttempts}`,
    );
  }

  const maxElapsedMs = options.maxElapsedMs;
  if (maxElapsedMs !== undefined && (!Number.isFinite(maxElapsedMs) || maxElapsedMs < 0)) {
    throw new RangeError(
      `retryWithBackoff: maxElapsedMs must be a non-negative finite number, received ${maxElapsedMs}`,
    );
  }

  const shouldRetry = options.shouldRetry ?? (() => true);
  const sleepFn = options.sleepFn ?? ((ms: number) => defaultSleep(ms, options.signal));
  const getRetryAfterMs = options.getRetryAfterMs;
  const isDecorrelated = options.jitterStrategy === 'decorrelated';
  let prevDelayMs = options.prevDelayMs;

  let elapsedMs = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error('Aborted');
    }

    try {
      return await fn(attempt);
    } catch (err) {
      const isLastAttempt = attempt + 1 >= maxAttempts;
      if (isLastAttempt || !shouldRetry(err)) {
        throw err;
      }

      let delay = computeBackoffDelayMs(attempt, { ...options, prevDelayMs });
      if (getRetryAfterMs) {
        const retryAfterMs = getRetryAfterMs(err);
        if (
          typeof retryAfterMs === 'number' &&
          Number.isFinite(retryAfterMs) &&
          retryAfterMs >= 0 &&
          retryAfterMs > delay
        ) {
          delay = retryAfterMs;
        }
      }
      if (maxElapsedMs !== undefined && elapsedMs + delay > maxElapsedMs) {
        throw err;
      }

      options.onRetry?.({ attempt, error: err, delayMs: delay });
      if (isDecorrelated) {
        prevDelayMs = delay;
      }
      await sleepFn(delay);
      elapsedMs += delay;
    }
  }

  throw new Error(`retryWithBackoff: failed after ${maxAttempts} attempts`);
}
