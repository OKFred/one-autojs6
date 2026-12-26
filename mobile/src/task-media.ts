import { isRecord } from "./protocol.js";
import { SHOT_INTERVAL, validJpeg, type LiveFrame } from "./task-media-demux.js";

/** Media supplied by the device adapter while it exclusively owns this task. */
export interface TaskVideoSource {
  start: (onFrame: (chunk: Uint8Array) => boolean) => Promise<void>;
  stop: () => Promise<void>;
  snapshot: (signal?: AbortSignal) => Promise<Uint8Array | null>;
}

/** Narrow task adapter API. It never receives Gate credentials or viewer messages. */
export interface TaskMedia {
  register: (source: TaskVideoSource) => () => void;
  finish: (failed: boolean) => Promise<void>;
}

/** Process-scoped video sink. Flow-control refusal invalidates the dependency chain. */
export interface TaskPublisher {
  write: (data: Uint8Array) => boolean;
  stop: () => void;
}

/** Only the trusted framework may open the transport or transcode screenshots. */
export interface MediaPort {
  send: (message: Record<string, unknown>) => boolean;
  close: () => void;
  /**
   * @param ticket One-use publisher authorization.
   * @param ready Check ownership immediately before starting the connected codec.
   * @param lost Revert to independent capture on video transport loss.
   * @param onFrame Check every outgoing frame against its owning viewer generation.
   * @returns Exclusive publisher for the current task.
   */
  publish: (ticket: string, ready: () => boolean, lost: () => void, onFrame: LiveFrame) => TaskPublisher;
  jpeg: (png: Uint8Array, signal: AbortSignal) => Promise<Uint8Array>;
}

const LEASE_MS = 5000;

/**
 * @param operation Internal adapter or codec call.
 * @param ms Remaining time budget.
 * @returns Value on completion, undefined on failure or timeout.
 */
async function bounded<T>(operation: () => Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms); }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** One non-reconnectable task lease. Closing the player must never cancel or restart a task. */
export class TaskMediaSession implements TaskMedia {
  private readonly started = performance.now();
  private deadline = 0;
  private live = false;
  private closed = false;
  private ending = false;
  private generation = 0;
  private source?: TaskVideoSource;
  private publisher?: TaskPublisher;
  private streaming = false;
  private stopping?: Promise<void>;
  private ticket?: string;
  private timer?: NodeJS.Timeout;
  private ticker?: NodeJS.Timeout;
  private lastShot = -Infinity;
  private lastAttempt = -Infinity;
  private videoAt = -Infinity;
  private regularCount = 0;
  private lastPhase?: string;
  private initialGrant?: () => void;
  private regularShot?: AbortController;
  private exceptionShot?: AbortController;
  private step = "running";
  private seq = 0;
  private completion?: Promise<void>;
  private pendingAck?: { seq: number; done: () => void };

  /** @param port Authenticated host adapter. @param signal Active task cancellation. */
  constructor(private readonly port: MediaPort, private readonly signal: AbortSignal) {
    this.timer = setTimeout(() => this.close(), LEASE_MS);
    signal.addEventListener("abort", this.interrupt, { once: true });
  }

  /** @returns Nothing. Cancel regular capture, retaining only the terminal evidence grant. */
  private readonly interrupt = () => this.stopWatching();

  /** @returns Whether the same server lease still authorizes terminal evidence. */
  private allowed(): boolean {
    return !this.closed && performance.now() < this.deadline;
  }

  /** @returns Whether regular capture is allowed at this instant. */
  private watching(): boolean {
    return !this.ending && !this.signal.aborted && this.live && this.allowed();
  }

  /** @param message Parsed, bounded text frame from the authenticated socket. @returns Nothing. */
  receive(message: unknown): void {
    if (this.closed) return;
    if (!isRecord(message) || (this.deadline && !this.allowed())) return this.close();
    if (message.type === "lease" && typeof message.live === "boolean") {
      this.deadline = performance.now() + LEASE_MS;
      this.initialGrant?.();
      if (!this.lastPhase && !this.ending) this.checkpoint(this.step);
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.close(), LEASE_MS);
      if (message.live && !this.live && !this.ending) {
        this.live = true;
        this.ticker = setInterval(() => void this.capture(false), SHOT_INTERVAL);
        void this.capture(false);
      } else if (!message.live && this.live) this.stopWatching();
    } else if (message.type === "start" && this.watching() && typeof message.ticket === "string" &&
               /^[A-Za-z0-9_-]{43}$/.test(message.ticket) && !this.ticket && !this.publisher) {
      this.ticket = message.ticket;
      this.startIfReady();
    } else if (message.type === "stop") {
      this.stopWatching();
    } else if (message.type === "ack" && Number.isSafeInteger(message.seq)) {
      if (this.pendingAck?.seq === message.seq) this.pendingAck?.done();
    } else {
      this.close();
    }
  }

  /** @param source Adapter tied to the original exclusive task. @returns Immediate detach callback. */
  register(source: TaskVideoSource): () => void {
    if (this.source || this.closed || this.ending) return () => {};
    this.source = source;
    this.startIfReady();
    void this.capture(false);
    return () => {
      if (this.source === source) {
        this.stopWatching();
        this.exceptionShot?.abort();
        this.source = undefined;
      }
    };
  }

  /** @returns Nothing. Wait for actual ICE and DTLS readiness before opening the frame source. */
  private startIfReady(): void {
    const source = this.source;
    if (!this.ticket || !source || !this.watching() || this.publisher || this.stopping) return;
    const ticket = this.ticket;
    this.ticket = undefined;
    const generation = this.generation;
    try {
      const current = (): boolean => this.publisher === publisher && this.source === source &&
        this.generation === generation && this.watching();
      const publisher: TaskPublisher = this.port.publish(ticket, () => {
        if (!current() || this.streaming) return false;
        this.streaming = true;
        void Promise.resolve().then(() => {
          if (!current()) return;
          return source.start(chunk => {
            if (!current()) return false;
            if (publisher.write(chunk)) return true;
            this.stopPublisher();
            return false;
          });
        }).catch(() => { if (this.publisher === publisher) this.stopPublisher(); });
        return true;
      }, () => { if (this.publisher === publisher) this.stopPublisher(); }, (_pts, jpeg) => {
        if (!current() || !this.streaming) return false;
        if (!jpeg) {
          this.videoAt = performance.now();
          this.regularShot?.abort();
        } else if (validJpeg(jpeg) && this.videoAt !== -Infinity) {
          this.frame(this.step, jpeg);
        }
        return current();
      });
      this.publisher = publisher;
    } catch {
      this.stopPublisher();
    }
  }

  /** @returns Nothing. A video transport failure leaves the independent keyframe lease intact. */
  private stopPublisher(): void {
    const publisher = this.publisher;
    this.publisher = undefined;
    this.videoAt = -Infinity;
    publisher?.stop();
    const source = this.source;
    if (this.streaming && source) {
      this.streaming = false;
      this.stopping = bounded(() => source.stop(), 500).then(() => {
        this.stopping = undefined;
        this.startIfReady();
      });
    }
  }

  /** @returns Nothing. Invalidate pending regular captures before stopping their dependencies. */
  private stopWatching(): void {
    this.generation++;
    this.live = false;
    this.ticket = undefined;
    clearInterval(this.ticker);
    this.regularShot?.abort();
    this.regularShot = undefined;
    this.stopPublisher();
  }

  /** @param phase Fixed safe state label. @returns Nothing. Ignore payloads, text and parameters. */
  checkpoint(phase: unknown): void {
    if (this.ending || typeof phase !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(phase)) return;
    this.step = phase;
    if (this.allowed() && this.lastPhase !== phase) {
      this.lastPhase = phase;
      this.emit("step", phase);
    }
    void this.capture(false);
  }

  /**
   * @param type Event class.
   * @param step Safe step or failure code.
   * @param jpeg Optional validated compressed image without a data URL.
   * @returns Sequence sent, or zero if the channel failed.
   */
  private emit(type: string, step: string, jpeg?: Uint8Array): number {
    if (!this.allowed()) return 0;
    const seq = ++this.seq;
    const event = { type, seq, elapsedMs: Math.floor(performance.now() - this.started), step,
      ...(jpeg ? { image: Buffer.from(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength).toString("base64") } : {}) };
    if (this.port.send(event)) return seq;
    this.close();
    return 0;
  }

  /**
   * @param step Original step for an independent screenshot, or current step for a live still.
   * @param jpeg Borrowed validated image, wiped by the caller.
   * @returns Sequence if this authorized regular image was admitted. Never consumes terminal capacity.
   */
  private frame(step: string, jpeg: Uint8Array): number {
    const now = performance.now();
    if (!this.watching() || this.regularCount >= 180 || now - this.lastShot < SHOT_INTERVAL) return 0;
    this.lastShot = now;
    this.regularCount++;
    return this.emit("frame", step, jpeg);
  }

  /** @param terminal True for the single handoff barrier. @returns Sequence of terminal evidence if sent. */
  private async capture(terminal: boolean): Promise<number> {
    const source = this.source;
    const step = this.step;
    const generation = this.generation;
    if (!source || !this.allowed()) return terminal ? this.emit("missed", "source-unavailable") : 0;
    if (!terminal) {
      const now = performance.now();
      if (!this.watching() || this.regularCount >= 180 || this.regularShot ||
          now - Math.max(this.lastShot, this.lastAttempt, this.videoAt) < SHOT_INTERVAL) return 0;
      this.lastAttempt = now;
    }
    const controller = new AbortController();
    if (terminal) this.exceptionShot = controller;
    else this.regularShot = controller;
    let jpeg: Uint8Array | undefined;
    try {
      jpeg = await bounded(async () => {
        controller.signal.throwIfAborted();
        const png = await source.snapshot(controller.signal);
        try {
          if (!png || controller.signal.aborted || png.length > 8 * 1024 * 1024 || !this.allowed() ||
              this.source !== source || (!terminal && (!this.watching() || generation !== this.generation))) return;
          const converted = await this.port.jpeg(png, controller.signal);
          if (!controller.signal.aborted) return converted;
          converted.fill(0);
        } finally {
          png?.fill(0);
        }
      }, 2500);
      if (controller.signal.aborted || !this.allowed() || source !== this.source ||
          (!terminal && (!this.watching() || generation !== this.generation))) return 0;
      if (!jpeg || !validJpeg(jpeg)) {
        return terminal ? this.emit("missed", "snapshot-unavailable") : 0;
      }
      return terminal ? this.emit("exception", step, jpeg) : this.frame(step, jpeg);
    } finally {
      jpeg?.fill(0);
      controller.abort();
      if (this.regularShot === controller) this.regularShot = undefined;
      if (this.exceptionShot === controller) this.exceptionShot = undefined;
    }
  }

  /** @param failed True for any execution interruption. @returns Bounded, idempotent evidence barrier. */
  finish(failed: boolean): Promise<void> {
    return this.completion ??= this.finishOnce(failed || this.signal.aborted).catch(() => this.close());
  }

  /** @param failed Original task result. @returns Nothing. Never alters the task result. */
  private async finishOnce(failed: boolean): Promise<void> {
    this.ending = true;
    this.stopWatching();
    await this.stopping;
    if (failed && !this.closed && !this.deadline) {
      await bounded(() => new Promise<void>(done => { this.initialGrant = done; }), 600);
    }
    if (failed && !this.closed) {
      const seq = await this.capture(true);
      if (seq && !this.closed) {
        await bounded(() => new Promise<void>(done => { this.pendingAck = { seq, done }; }), 700);
      }
    }
    this.close();
  }

  /** @returns Nothing. Invalidate ownership immediately on socket loss, expiry or revocation. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.signal.removeEventListener("abort", this.interrupt);
    this.exceptionShot?.abort();
    this.initialGrant?.();
    this.pendingAck?.done();
    clearTimeout(this.timer);
    this.stopWatching();
    this.port.close();
  }
}
