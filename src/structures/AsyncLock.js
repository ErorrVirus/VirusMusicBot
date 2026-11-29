/**
 * Per-key FIFO asynchronous mutex lock with timeout protection.
 * Prevents concurrent mutations on per-guild playback and queue state.
 * Note: Never call acquire/runExclusive for the same key from inside an already held lock.
 */
class AsyncLock {
    constructor(defaultTimeoutMs = 15000) {
        this.queues = new Map();
        this.defaultTimeoutMs = defaultTimeoutMs;
    }

    async runExclusive(key, fn, timeoutMs = this.defaultTimeoutMs) {
        const k = String(key);
        const previous = this.queues.get(k) || Promise.resolve();

        let releaseCurrent;
        const current = new Promise(resolve => {
            releaseCurrent = resolve;
        });

        const tail = previous.then(() => current, () => current);
        this.queues.set(k, tail);

        // Helper to safely clean up queue entry once this tail promise chain settles,
        // provided no subsequent operation has appended to the queue.
        const scheduleTailCleanup = () => {
            tail.then(() => {
                if (this.queues.get(k) === tail) {
                    this.queues.delete(k);
                }
            }, () => {
                if (this.queues.get(k) === tail) {
                    this.queues.delete(k);
                }
            });
        };

        // Wait for our turn with timeout protection against deadlocked upstream promises
        let timer = null;
        try {
            await Promise.race([
                previous,
                new Promise((_, reject) => {
                    timer = setTimeout(() => {
                        reject(new Error(`AsyncLock acquire timeout after ${timeoutMs}ms for key "${k}"`));
                    }, timeoutMs);
                    if (timer.unref) timer.unref();
                })
            ]);
        } catch (err) {
            // We timed out waiting or previous chain failed.
            // 1. Release our slot so subsequent waiters in the chain are unblocked once previous settles.
            releaseCurrent();

            // 2. Schedule queue cleanup ONLY after this tail promise settles (when previous finishes).
            //    NEVER delete this.queues synchronously here, because an earlier operation still holds the lock!
            scheduleTailCleanup();

            throw err;
        } finally {
            if (timer) clearTimeout(timer);
        }

        try {
            return await fn();
        } finally {
            releaseCurrent();
            if (this.queues.get(k) === tail) {
                this.queues.delete(k);
            }
        }
    }

    isLocked(key) {
        return this.queues.has(String(key));
    }
}

module.exports = AsyncLock;
