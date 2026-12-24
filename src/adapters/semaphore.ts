import { SwarmAdapterError } from "../types.js";

export function abortedError(message = "Call aborted."): SwarmAdapterError {
  return new SwarmAdapterError({ code: "timeout", message, retryable: false });
}

interface SemaphoreWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

/**
 * Counting semaphore with direct slot handoff: release() transfers the slot to
 * the next waiter synchronously, so a concurrent acquire() can never steal a
 * slot that was already promised (the old decrement-then-wake pattern allowed
 * active > max under burst). Waiters can be cancelled via AbortSignal.
 */
export class Semaphore {
  private active = 0;
  private queue: SemaphoreWaiter[] = [];

  constructor(private readonly max: number) {}

  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(abortedError("Aborted before acquiring a concurrency slot."));
    }
    if (this.active < this.max) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: SemaphoreWaiter = { resolve, reject, cleanup: () => {} };
      if (signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(waiter);
          if (idx >= 0) this.queue.splice(idx, 1);
          reject(abortedError("Aborted while waiting for a concurrency slot."));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
      }
      this.queue.push(waiter);
    });
  }

  get idle(): boolean { return this.active === 0; }

  release(): void {
    const next = this.queue.shift();
    if (next) {
      // Slot transfers directly to the waiter; active stays unchanged.
      next.cleanup();
      next.resolve();
    } else {
      this.active = Math.max(0, this.active - 1);
    }
  }
}
