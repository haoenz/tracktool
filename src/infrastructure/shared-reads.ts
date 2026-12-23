import { AppError, checkCancelled } from "../domain/errors.js";

type Pending<T> = {
  promise: Promise<T>;
  controller: AbortController;
  users: number;
};

/** Callers must validate ownership before joining a read. Only the last subscriber may cancel it. */
export class SharedReads<T> {
  private pending = new Map<string, Pending<T>>();

  async run(
    key: string,
    signal: AbortSignal | undefined,
    read: (shared: AbortSignal) => Promise<T>,
  ): Promise<T> {
    checkCancelled(signal);
    let job = this.pending.get(key);
    if (!job || job.controller.signal.aborted) {
      const controller = new AbortController();
      const fresh = { controller, users: 0, promise: read(controller.signal) };
      this.pending.set(key, fresh);
      const remove = () => {
        if (this.pending.get(key) === fresh) this.pending.delete(key);
      };
      void fresh.promise.then(remove, remove);
      job = fresh;
    }
    return this.subscribe(job, signal);
  }

  private subscribe(job: Pending<T>, signal?: AbortSignal): Promise<T> {
    job.users++;
    return new Promise((resolve, reject) => {
      let done = false;
      const release = () => {
        if (done) return false;
        done = true;
        signal?.removeEventListener("abort", abort);
        job.users--;
        return true;
      };
      const abort = () => {
        if (!release()) return;
        reject(new AppError("CANCELLED", "操作已取消"));
        if (!job.users) job.controller.abort();
      };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      void job.promise.then(
        (result) => {
          if (release()) resolve(result);
        },
        (error) => {
          if (release()) reject(error);
        },
      );
    });
  }
}
