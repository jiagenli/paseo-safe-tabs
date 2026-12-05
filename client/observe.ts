import type { PluginClientContext } from "@getpaseo/plugin/client";

const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;

type AgentsListResult = Awaited<
  ReturnType<PluginClientContext["paseo"]["agents"]["list"]>
>;
type AgentsSubscription = NonNullable<AgentsListResult["subscription"]>;
type AgentsSubscriptionObserver = Parameters<AgentsSubscription["subscribe"]>[0];

export type PluginRealtimeMessage = Parameters<
  AgentsSubscriptionObserver["update"]
>[0];

export interface SubscribedListObserver<TEntry, TUpdate = PluginRealtimeMessage> {
  snapshot(snapshot: { entries: TEntry[]; subscriptionId: string }): void;
  update(message: TUpdate): void;
  error?(error: unknown): void;
}

export interface SubscribedListHandle<TEntry, TUpdate = PluginRealtimeMessage> {
  subscribe(observer: SubscribedListObserver<TEntry, TUpdate>): () => void;
  release(): Promise<void>;
}

export interface SubscribedListResult<TEntry, TUpdate = PluginRealtimeMessage> {
  readonly entries: readonly TEntry[];
  readonly subscription?: SubscribedListHandle<TEntry, TUpdate>;
}

export interface ObserveListWithRetryOptions<
  TEntry,
  TUpdate = PluginRealtimeMessage,
> {
  readonly signal: AbortSignal;
  readonly subscribe: (
    signal: AbortSignal,
  ) => Promise<SubscribedListResult<TEntry, TUpdate>>;
  readonly onSnapshot: (entries: readonly TEntry[]) => void;
  readonly onUpdate: (message: TUpdate) => void;
}

export function observeListWithRetry<TEntry, TUpdate = PluginRealtimeMessage>(
  options: ObserveListWithRetryOptions<TEntry, TUpdate>,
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
