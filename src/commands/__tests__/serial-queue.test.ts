import { describe, expect, it } from 'vitest';
import { SerialQueue } from '../serial-queue.js';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('SerialQueue', () => {
  it('runs one job at a time, in order', async () => {
    const q = new SerialQueue();
    const a = deferred<string>();
    const b = deferred<string>();
    const started: string[] = [];
    const ra = q.enqueue(() => {
      started.push('a');
      return a.promise;
    });
    const rb = q.enqueue(() => {
      started.push('b');
      return b.promise;
    });
    expect(ra.ahead).toBe(0);
    expect(rb.ahead).toBe(1);
    expect(q.size).toBe(2);
    await tick();
    expect(started).toEqual(['a']);

    a.resolve('A');
    expect(await ra.result).toBe('A');
    await tick();
    expect(started).toEqual(['a', 'b']);
    b.resolve('B');
    expect(await rb.result).toBe('B');
    await tick();
    expect(q.size).toBe(0);
  });

  it('keeps going after a failed job', async () => {
    const q = new SerialQueue();
    const failed = q.enqueue(async () => {
      throw new Error('boom');
    });
    const next = q.enqueue(async () => 'ok');
    await expect(failed.result).rejects.toThrow('boom');
    expect(await next.result).toBe('ok');
  });

  it('turns a synchronous throw into a rejection', async () => {
    const q = new SerialQueue();
    const r = q.enqueue((): Promise<void> => {
      throw new Error('sync');
    });
    await expect(r.result).rejects.toThrow('sync');
    expect(await q.enqueue(async () => 1).result).toBe(1);
  });

  it('reports the position as the queue moves', async () => {
    const q = new SerialQueue();
    const a = deferred<void>();
    const b = deferred<void>();
    q.enqueue(() => a.promise);
    q.enqueue(() => b.promise);
    const positions: number[] = [];
    const c = q.enqueue(
      async () => 'c',
      (n) => positions.push(n),
    );
    expect(c.ahead).toBe(2);

    a.resolve();
    await tick();
    expect(positions).toEqual([1]);
    b.resolve();
    expect(await c.result).toBe('c');
    expect(positions).toEqual([1, 0]);
  });
});
