interface Entry {
  start: () => void;
  onAhead: ((ahead: number) => void) | undefined;
}

export interface Enqueued<T> {
  /** Jobs ahead of this one when it was added (0 = started right away). */
  ahead: number;
  result: Promise<T>;
}

/**
 * Runs jobs one at a time, in arrival order. `/zzparse` uses one per
 * process so concurrent runs can't stack WCL requests (rate limit) or
 * Anthropic calls. A failed job doesn't stop the queue.
 */
export class SerialQueue {
  private readonly waiting: Entry[] = [];
  private running = false;

  /** Running plus waiting jobs. */
  get size(): number {
    return this.waiting.length + (this.running ? 1 : 0);
  }

  /**
   * `onAhead` is called with the new number of jobs ahead each time the
   * queue moves while this job waits (down to 0 when it starts).
   */
  enqueue<T>(
    job: () => Promise<T>,
    onAhead?: (ahead: number) => void,
  ): Enqueued<T> {
    const ahead = this.size;
    const result = new Promise<T>((resolve, reject) => {
      this.waiting.push({
        onAhead,
        start: () => {
          Promise.resolve()
            .then(job)
            .then(resolve, reject)
            .finally(() => {
              this.running = false;
              this.next();
            });
        },
      });
    });
    this.next();
    return { ahead, result };
  }

  private next(): void {
    if (this.running) return;
    const entry = this.waiting.shift();
    if (!entry) return;
    this.running = true;
    this.waiting.forEach((e, i) => e.onAhead?.(i + 1));
    entry.onAhead?.(0);
    entry.start();
  }
}
