// Bounded semaphore for per-bot concurrency (TECHNICAL.md §9.3, §14).

export class Semaphore {
  readonly #max: number;
  #inFlight = 0;
  readonly #queue: Array<() => void> = [];

  constructor(max: number) {
    this.#max = Math.max(1, max);
  }

  async acquire(): Promise<() => void> {
    if (this.#inFlight < this.#max) {
      this.#inFlight++;
      return this.#release.bind(this);
    }
    await new Promise<void>((resolve) => this.#queue.push(resolve));
    this.#inFlight++;
    return this.#release.bind(this);
  }

  #release(): void {
    this.#inFlight--;
    const next = this.#queue.shift();
    if (next) next();
  }
}
