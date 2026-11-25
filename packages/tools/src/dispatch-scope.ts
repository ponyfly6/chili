import type { ModelSelection } from "@chili/protocol";

/** Shared by the dispatch scopes of one user prompt, including continuation turns. */
export class ToolReviewFailureGuard {
  private consecutiveFailures = 0;
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;

  recordDecision(): void {
    this.consecutiveFailures = 0;
  }

  recordFailure(): void {
    if (++this.consecutiveFailures === 3) {
      this.controller.abort(new Error("Automatic reviewer unavailable after 3 consecutive failures. Check the reviewer model and credentials, or switch to Full Access, then retry."));
    }
  }

  /**
   * End the prompt this guard belongs to (rejection circuit breaker, deny with
   * feedback). Pending reviews and human waits observe the same signal, so
   * nested calls that have not started yet are cancelled. Counts stay separate.
   */
  interrupt(error: Error): void {
    if (!this.controller.signal.aborted) this.controller.abort(error);
  }
}

export interface ToolDispatchRequest {
  toolName: string;
  input: unknown;
}

export interface ToolDispatchScopeOptions {
  modelSelection?: ModelSelection | null;
  reviewFailures?: ToolReviewFailureGuard;
  maxConcurrentCalls?: number;
  beforeCall?: (request: ToolDispatchRequest) => void | Promise<void>;
}

interface Waiter {
  safe: boolean;
  grant: (release: () => void) => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
  onAbort: () => void;
}

/** One turn's fair execution gate. Orchestrators never acquire a child permit. */
export class ToolDispatchScope {
  readonly maxConcurrentCalls: number;
  readonly modelSelection: ModelSelection | null | undefined;
  readonly reviewFailures: ToolReviewFailureGuard;
  private active = 0;
  private exclusive = false;
  private readonly queue: Waiter[] = [];
  private budgetFailure: unknown;
  private fatalFailure: Error | undefined;
  private readonly controller = new AbortController();
  get signal(): AbortSignal { return this.controller.signal; }

  fail(error: Error): void {
    this.fatalFailure ??= error;
    this.controller.abort(this.fatalFailure);
  }

  throwIfFailed(): void {
    if (this.fatalFailure) throw this.fatalFailure;
  }

  constructor(private readonly options: ToolDispatchScopeOptions = {}) {
    this.modelSelection = options.modelSelection && Object.freeze({ ...options.modelSelection });
    this.reviewFailures = options.reviewFailures ?? new ToolReviewFailureGuard();
    this.maxConcurrentCalls = options.maxConcurrentCalls ?? 10;
    if (!Number.isInteger(this.maxConcurrentCalls) || this.maxConcurrentCalls < 1) {
      throw new Error("maxConcurrentCalls must be a positive integer");
    }
  }

  async checkNestedCall(request: ToolDispatchRequest): Promise<void> {
    this.throwIfFailed();
    if (this.budgetFailure !== undefined) throw this.budgetFailure;
    try {
      await this.options.beforeCall?.(request);
    } catch (error) {
      this.budgetFailure = error ?? new Error("Tool call budget exhausted");
      throw this.budgetFailure;
    }
    if (this.budgetFailure !== undefined) throw this.budgetFailure;
  }

  acquire(safe: boolean, signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    return new Promise((grant, reject) => {
      const waiter: Waiter = {
        safe, grant, reject,
        ...(signal ? { signal } : {}),
        onAbort: () => {
          const index = this.queue.indexOf(waiter);
          if (index < 0) return;
          this.queue.splice(index, 1);
          signal?.removeEventListener("abort", waiter.onAbort);
          reject(signal?.reason ?? new DOMException("Tool call aborted", "AbortError"));
          this.drain();
        },
      };
      this.queue.push(waiter);
      signal?.addEventListener("abort", waiter.onAbort, { once: true });
      this.drain();
    });
  }

  private drain(): void {
    while (!this.exclusive && this.active < this.maxConcurrentCalls) {
      const waiter = this.queue[0];
      if (!waiter || (!waiter.safe && this.active > 0)) return;
      this.queue.shift();
      waiter.signal?.removeEventListener("abort", waiter.onAbort);
      this.active++;
      this.exclusive = !waiter.safe;
      let released = false;
      waiter.grant(() => {
        if (released) return;
        released = true;
        this.active--;
        if (!waiter.safe) this.exclusive = false;
        this.drain();
      });
    }
  }
}
