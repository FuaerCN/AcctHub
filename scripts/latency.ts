// 只保留整数毫秒对应的次数，分位数沿用排序后向下取整的下标。
export class Latency {
  private readonly bins = new Map<number, number>();
  count = 0;
  add(ms: number) {
    const value = Math.round(ms);
    this.bins.set(value, (this.bins.get(value) ?? 0) + 1);
    this.count++;
  }
  percentile(fraction: number) {
    let rank = Math.floor((this.count - 1) * fraction);
    for (const [ms, n] of [...this.bins].sort(([a], [b]) => a - b)) {
      if (rank < n) return ms;
      rank -= n;
    }
    return 0;
  }
  reset() {
    this.bins.clear();
    this.count = 0;
  }
}
