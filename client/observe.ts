import type { OwnedSubscription } from "@getpaseo/client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";

const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;

export interface SubscribedListResult<TEntry> {
  readonly entries: readonly TEntry[];
  readonly subscription?: OwnedSubscription<{ entries: TEntry[] }>;
}

export interface ObserveListWithRetryOptions<TEntry> {
  readonly signal: AbortSignal;
  readonly subscribe: (signal: AbortSignal) => Promise<SubscribedListResult<TEntry>>;
  readonly onSnapshot: (entries: readonly TEntry[]) => void;
  readonly onUpdate: (message: SessionOutboundMessage) => void;
}

export function observeListWithRetry<TEntry>(
  options: ObserveListWithRetryOptions<TEntry>,
): () => void {
  let disposed = options.signal.aborted;
  let backoffIndex = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let activeAttempt: AbortController | null = null;
  let releaseActiveSubscription: (() => void) | null = null;
  let generation = 0;

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const cleanupCurrentAttempt = () => {
    clearRetryTimer();
    if (activeAttempt !== null) {
      activeAttempt.abort();
      activeAttempt = null;
    }
    if (releaseActiveSubscription !== null) {
      const release = releaseActiveSubscription;
      releaseActiveSubscription = null;
      release();
    }
  };

  const scheduleRetry = (failedGeneration: number) => {
    if (disposed || failedGeneration !== generation) return;
    generation += 1;
    cleanupCurrentAttempt();

    const delay =
      RETRY_DELAYS_MS[Math.min(backoffIndex, RETRY_DELAYS_MS.length - 1)] ?? 8_000;
    backoffIndex = Math.min(backoffIndex + 1, RETRY_DELAYS_MS.length - 1);
    const scheduledGeneration = generation;

    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!disposed && scheduledGeneration === generation) {
        startAttempt();
      }
    }, delay);
  };

  const startAttempt = () => {
    if (disposed) return;
    cleanupCurrentAttempt();

    const attemptGeneration = ++generation;
    const attemptController = new AbortController();
    activeAttempt = attemptController;

    void options
      .subscribe(attemptController.signal)
      .then(({ entries, subscription }) => {
        if (disposed || attemptGeneration !== generation) {
          void subscription?.release().catch(() => {});
          return;
        }

        backoffIndex = 0;
        if (!subscription) {
          options.onSnapshot(entries);
          return;
        }

        let deliveredInitialSnapshot = false;
        let unsubscribe = () => {};
        releaseActiveSubscription = () => {
          unsubscribe();
          void subscription.release().catch(() => {});
        };

        try {
          unsubscribe = subscription.subscribe({
            snapshot: (snap) => {
              if (disposed || attemptGeneration !== generation) return;
              deliveredInitialSnapshot = true;
              backoffIndex = 0;
              options.onSnapshot(snap.entries);
            },
            update: (message) => {
              if (disposed || attemptGeneration !== generation) return;
              backoffIndex = 0;
              options.onUpdate(message);
            },
            error: () => {
              scheduleRetry(attemptGeneration);
            },
          });
        } catch {
          scheduleRetry(attemptGeneration);
          return;
        }

        if (!deliveredInitialSnapshot && !disposed && attemptGeneration === generation) {
          options.onSnapshot(entries);
        }
      })
      .catch(() => {
        scheduleRetry(attemptGeneration);
      });
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    generation += 1;
    options.signal.removeEventListener("abort", dispose);
    cleanupCurrentAttempt();
  };

  if (disposed) {
    return () => {};
  }

  options.signal.addEventListener("abort", dispose, { once: true });
  startAttempt();
  return dispose;
}
