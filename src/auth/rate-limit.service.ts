import { Injectable } from "@nestjs/common";

/**
 * In-process sliding-window rate limiter. Single-instance deployment on
 * vapeserver; for multiple replicas move to the reverse proxy or Redis.
 */
@Injectable()
export class RateLimitService {
  private readonly hits = new Map<string, number[]>();

  /**
   * Records a hit for the key. Returns false when the limit is exceeded
   * (the hit is still counted, so abuse keeps the bucket full).
   */
  hit(key: string, limit: number, windowMs: number): boolean {
    const now = Date.now();
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < windowMs);
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) this.prune(now, windowMs);
    return recent.length <= limit;
  }

  /** Test hook: forget all recorded hits. */
  reset(): void {
    this.hits.clear();
  }

  private prune(now: number, windowMs: number): void {
    for (const [key, times] of this.hits) {
      const recent = times.filter((t) => now - t < windowMs);
      if (recent.length === 0) this.hits.delete(key);
      else this.hits.set(key, recent);
    }
  }
}
