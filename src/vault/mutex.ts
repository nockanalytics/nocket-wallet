/**
 * Per-key FIFO async mutex map.
 *
 * Guarantees exclusive serialized access per account ID (preventing double-click
 * races or overlapping sync/send mutations) while allowing independent accounts
 * to execute concurrently. Evicts map entries as soon as the queue drains.
 */

export class AccountMutexMap {
  private readonly tails = new Map<string, Promise<void>>();

  async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let releaseCurrent: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const tail = prev.then(() => current);
    this.tails.set(key, tail);

    await prev;
    try {
      return await fn();
    } finally {
      if (releaseCurrent !== undefined) {
        releaseCurrent();
      }
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    }
  }

  activeKeyCount(): number {
    return this.tails.size;
  }
}
