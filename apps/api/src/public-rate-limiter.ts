interface RateBucket {
  count: number;
  resetAt: number;
}

export class PublicRateLimiter {
  private readonly buckets = new Map<string, RateBucket>();
  private nextPrune = 0;

  public constructor(private readonly now: () => number) {}

  public isAllowed(key: string, limit: number): boolean {
    const timestamp = this.now();
    this.prune(timestamp);
    const current = this.buckets.get(key);
    return current
      ? current.resetAt <= timestamp || current.count < limit
      : this.buckets.size < 10_000;
  }

  public record(key: string, windowMs: number): void {
    const timestamp = this.now();
    const current = this.buckets.get(key);
    if (!current || current.resetAt <= timestamp) {
      if (!current && this.buckets.size >= 10_000) return;
      this.buckets.set(key, { count: 1, resetAt: timestamp + windowMs });
      return;
    }
    current.count += 1;
  }

  private prune(timestamp: number): void {
    if (timestamp < this.nextPrune) return;
    this.nextPrune = timestamp + 5000;
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= timestamp) this.buckets.delete(key);
    }
  }
}
