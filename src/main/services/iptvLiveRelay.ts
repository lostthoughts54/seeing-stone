interface Listener {
  controller: ReadableStreamDefaultController<Uint8Array>;
  recording: boolean;
  detach(): void;
}

/** The recording reader controls backpressure when both consumers are attached. */
export class IptvLiveRelay {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly listeners = new Set<Listener>();
  private reading = false;
  private ended = false;

  constructor(response: Response) {
    this.reader = response.body!.getReader();
    this.contentType = response.headers.get("content-type") ?? "application/octet-stream";
  }

  readonly contentType: string;

  subscribe(signal: AbortSignal, recording: boolean): ReadableStream<Uint8Array> {
    let listener: Listener | undefined;
    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        if (signal.aborted || this.ended) { controller.close(); return; }
        const abort = () => { listener?.detach(); controller.close(); };
        listener = {
          controller,
          recording,
          detach: () => {
            signal.removeEventListener("abort", abort);
            this.listeners.delete(listener!);
            void this.pump();
          },
        };
        this.listeners.add(listener);
        signal.addEventListener("abort", abort, { once: true });
      },
      pull: () => { void this.pump(); },
      cancel: () => listener?.detach(),
    }, new ByteLengthQueuingStrategy({ highWaterMark: 1024 * 1024 }));
  }

  close(): void {
    this.finish();
    void this.reader.cancel().catch(() => undefined);
  }

  private hasDemand(): boolean {
    const recorder = [...this.listeners].find((listener) => listener.recording);
    return recorder ? (recorder.controller.desiredSize ?? 0) > 0
      : [...this.listeners].some(({ controller }) => (controller.desiredSize ?? 0) > 0);
  }

  private async pump(): Promise<void> {
    if (this.reading || this.ended || !this.hasDemand()) return;
    this.reading = true;
    try {
      while (!this.ended && this.hasDemand()) {
        const chunk = await this.reader.read();
        if (chunk.done) { this.finish(); return; }
        // A paused viewer can fill its time-shift buffer. Keep recording the
        // broadcast and let that viewer rejoin the stream at its new position.
        for (const { controller } of this.listeners) {
          if ((controller.desiredSize ?? 0) > 0) controller.enqueue(chunk.value);
        }
      }
    } catch { this.finish(); }
    finally { this.reading = false; }
  }

  private finish(): void {
    if (this.ended) return;
    this.ended = true;
    for (const listener of this.listeners) {
      listener.detach();
      listener.controller.close();
    }
  }
}
