/** Expected cancellation of work that its invocation no longer needs. */
export class StorageCancelled extends Error {
  constructor() {
    super("Storage operation cancelled");
    this.name = "StorageCancelled";
  }
}

/** One budget per overlapping storage flow, never shared across invocations.
 * Four body-owning leases leave room for the service-binding/RPC call chain. */
export class StorageBudget {
  active = 0;
  peak = 0;
  private readonly waiting: {
    start: () => void;
    signal?: AbortSignal;
    cancel: () => void;
  }[] = [];
  constructor(readonly limit = 4) {}
  get queued() {
    return this.waiting.length;
  }
  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new StorageCancelled());
    return new Promise((resolve, reject) => {
      const waiter = {
        ...(signal ? { signal } : {}),
        start: () => {
          signal?.removeEventListener("abort", waiter.cancel);
          this.active++;
          this.peak = Math.max(this.peak, this.active);
          let live = true;
          resolve(() => {
            if (!live) return;
            live = false;
            this.active--;
            this.waiting.shift()?.start();
          });
        },
        cancel: () => {
          const at = this.waiting.indexOf(waiter);
          if (at >= 0) this.waiting.splice(at, 1);
          signal?.removeEventListener("abort", waiter.cancel);
          reject(new StorageCancelled());
        },
      };
      if (this.active < this.limit) waiter.start();
      else {
        this.waiting.push(waiter);
        signal?.addEventListener("abort", waiter.cancel, { once: true });
      }
    });
  }
}
