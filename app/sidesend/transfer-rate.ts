const WINDOW_MS = 4_000;
const SAMPLE_MS = 125;
const WARMUP_MS = 500;
export const TRANSFER_STALL_MS = 2_500;

type Point = { bytes: number; at: number };

export type TransferRateView = {
  speedBps?: number;
  lastProgressAt: number;
};

/** A bounded, monotonic rolling estimate. Call note() only for actual completed
 * plaintext bytes. All timestamps must come from the same monotonic clock. */
export class TransferRate {
  private points: Point[];
  private latest: Point;

  constructor(startedAt: number) {
    this.latest = { bytes: 0, at: startedAt };
    this.points = [this.latest];
  }

  note(totalBytes: number, time: number) {
    if (!Number.isSafeInteger(totalBytes) || totalBytes <= this.latest.bytes ||
        !Number.isFinite(time) || time < this.latest.at) return;
    if (time - this.latest.at >= TRANSFER_STALL_MS) {
      // Start a new estimate rather than carrying an old speed into recovery.
      this.points = [{ bytes: this.latest.bytes, at: time }];
    }
    this.latest = { bytes: totalBytes, at: time };
    if (time - this.points[this.points.length - 1].at >= SAMPLE_MS) {
      this.points.push(this.latest);
    }
    // Keep at most one point just outside the window as its baseline.
    while (this.points.length > 1 && this.points[1].at <= time - WINDOW_MS) {
      this.points.shift();
    }
  }

  snapshot(time: number): TransferRateView {
    const { bytes, at: lastProgressAt } = this.latest;
    const idle = time - lastProgressAt;
    if (!Number.isFinite(time) || idle < 0 || idle >= TRANSFER_STALL_MS) return { lastProgressAt };
    let baseline = this.points[0];
    for (const point of this.points) {
      if (point.at > time - WINDOW_MS) break;
      baseline = point;
    }
    const elapsed = time - baseline.at;
    if (elapsed < WARMUP_MS || bytes === baseline.bytes) return { lastProgressAt };
    return { speedBps: (bytes - baseline.bytes) * 1_000 / elapsed, lastProgressAt };
  }
}
