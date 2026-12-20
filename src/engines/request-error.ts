const MAX_RETRY_AFTER_MS = 10000;

/** A failed model request, with what is known about sending it again. */
export class RequestError extends Error {
  constructor(message: string, readonly temporary: boolean, readonly retryAfterMs = 0) {
    super(message);
  }
}

// A wrong key, model or parameter fails the same way every time.
export function isTemporaryStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export function httpError(res: Response, message: string): RequestError {
  const seconds = Number(res.headers.get('retry-after'));
  const retryAfterMs = seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS) : 0;
  return new RequestError(message, isTemporaryStatus(res.status), retryAfterMs);
}
