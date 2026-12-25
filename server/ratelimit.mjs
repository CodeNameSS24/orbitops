/**
 * Sliding-window in-memory rate limiter.
 * Returns { allowed, remaining, resetAt } per key.
 */
export class RateLimiter {
  constructor({ windowMs = 60_000, max = 60 } = {}) {
    this.windowMs = windowMs;
    this.max = max;
    this.buckets = new Map();
  }

  check(key, now = Date.now()) {
    const cutoff = now - this.windowMs;
    let hits = this.buckets.get(key);
    if (!hits) {
      hits = [];
      this.buckets.set(key, hits);
    }
    while (hits.length > 0 && hits[0] <= cutoff) {
      hits.shift();
    }
    if (hits.length >= this.max) {
      return {
        allowed: false,
        remaining: 0,
        resetAt: hits[0] + this.windowMs,
      };
    }
    hits.push(now);
    return {
      allowed: true,
      remaining: this.max - hits.length,
      resetAt: hits[0] + this.windowMs,
    };
  }

  prune(now = Date.now()) {
    const cutoff = now - this.windowMs;
    for (const [key, hits] of this.buckets.entries()) {
      while (hits.length > 0 && hits[0] <= cutoff) hits.shift();
      if (hits.length === 0) this.buckets.delete(key);
    }
  }
}
