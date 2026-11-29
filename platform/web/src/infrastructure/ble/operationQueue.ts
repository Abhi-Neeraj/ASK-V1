// Shared by both Bluetooth links (the website's and the phone's): the locket's radio, the browser and the phone's
// Bluetooth stack all accept ONE operation at a time, so every read, write and subscription goes through this queue,
// and one that never answers gives up instead of holding every later operation back for ever.

/** Reads and writes get a few seconds. */
export const OPERATION_TIMEOUT_MS = 15_000;
/** Connecting, and a read that makes the system ask for a pairing code, wait for a person. */
export const SLOW_OPERATION_TIMEOUT_MS = 120_000;
/** How long the system is given to finish pairing before the first read is tried again. */
export const BOND_RETRY_DELAY_MS = 1_500;

export const NO_ANSWER_MESSAGE = "The locket did not answer in time.";

export class OperationQueue {
  private tail: Promise<unknown> = Promise.resolve();

  /** Runs `operation` after every earlier one has finished (or given up), and gives up itself after `timeoutMs`. */
  run<T>(operation: () => Promise<T>, timeoutMs = OPERATION_TIMEOUT_MS): Promise<T> {
    const guarded = () =>
      new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(NO_ANSWER_MESSAGE)), timeoutMs);
        operation().then(
          (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          (error: unknown) => {
            clearTimeout(timer);
            reject(error);
          },
        );
      });
    const next = this.tail.then(guarded, guarded);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

/**
 * Pairing starts when the locket's protected value is read for the first time: the system asks for the code (or, with
 * no code, just pairs), and that first read often fails while the pairing is still settling. So the read is tried
 * again, after a pause and after `recover` (the phone reconnects here, because Android drops the link while it pairs).
 * The last failure is thrown: it means a wrong code, a cancelled box, or a stale pairing on the phone.
 */
export async function bondWithRetry({
  attempt,
  recover,
  attempts = 2,
  delayMs = BOND_RETRY_DELAY_MS,
}: {
  attempt: () => Promise<unknown>;
  recover?: () => Promise<void>;
  attempts?: number;
  delayMs?: number;
}): Promise<void> {
  let lastError: unknown;
  for (let n = 0; n < attempts; n += 1) {
    if (n > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      await recover?.();
    }
    try {
      await attempt();
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}
