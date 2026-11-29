import { describe, expect, it, vi } from "vitest";
import { bondWithRetry, OperationQueue } from "@/infrastructure/ble/operationQueue";

describe("OperationQueue", () => {
  it("runs operations one after another, in the order they were asked", async () => {
    const queue = new OperationQueue();
    const log: string[] = [];
    const slow = queue.run(async () => {
      log.push("a start");
      await new Promise((resolve) => setTimeout(resolve, 10));
      log.push("a end");
    });
    const fast = queue.run(async () => {
      log.push("b");
    });
    await Promise.all([slow, fast]);
    expect(log).toEqual(["a start", "a end", "b"]);
  });

  it("lets later operations run after one fails, and passes the failure to its own caller", async () => {
    const queue = new OperationQueue();
    const failed = queue.run(async () => {
      throw new Error("radio said no");
    });
    const next = queue.run(async () => "fine");
    await expect(failed).rejects.toThrow("radio said no");
    await expect(next).resolves.toBe("fine");
  });

  it("gives up on an operation that never answers, so the ones behind it still run", async () => {
    vi.useFakeTimers();
    try {
      const queue = new OperationQueue();
      const stuck = queue.run(() => new Promise<void>(() => undefined), 1_000);
      const next = queue.run(async () => "after");
      const outcome = expect(stuck).rejects.toThrow(/did not answer/);
      await vi.advanceTimersByTimeAsync(1_001);
      await outcome;
      await expect(next).resolves.toBe("after");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("bondWithRetry", () => {
  it("returns at once when the first read works, without recovering", async () => {
    const attempt = vi.fn(async () => "proof");
    const recover = vi.fn(async () => undefined);
    await bondWithRetry({ attempt, recover, delayMs: 0 });
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(recover).not.toHaveBeenCalled();
  });

  it("recovers, then tries again, and throws the last failure when every try fails", async () => {
    const attempt = vi.fn().mockRejectedValueOnce(new Error("first")).mockRejectedValueOnce(new Error("second"));
    const recover = vi.fn(async () => undefined);
    await expect(bondWithRetry({ attempt, recover, delayMs: 0 })).rejects.toThrow("second");
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(recover).toHaveBeenCalledTimes(1);
  });

  it("succeeds on the second try", async () => {
    const attempt = vi.fn().mockRejectedValueOnce(new Error("first")).mockResolvedValueOnce("proof");
    await bondWithRetry({ attempt, delayMs: 0 });
    expect(attempt).toHaveBeenCalledTimes(2);
  });
});
