import { waitUntil } from '@vercel/functions';

/**
 * Schedules background work using Vercel's waitUntil when running on Vercel,
 * or detached promise execution locally.
 */
export function runInBackground(promise: Promise<unknown>): void {
  const safe = promise.catch(() => undefined);
  try {
    if (process.env.VERCEL === '1') {
      waitUntil(safe);
      return;
    }
  } catch {
    // Fallback outside Vercel request context
  }
  void safe;
}
