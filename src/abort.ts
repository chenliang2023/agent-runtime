// A provider may ignore cancellation or settle after the Turn has already ended.
export async function abortable<T>(signal: AbortSignal, run: () => T | Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let onAbort!: () => void;
  try {
    return await new Promise<T>((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve(run()).then(resolve, reject);
    });
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
