import { GitProtocolError } from "./types";

export const MAX_PACKET = 65520;
export const FLUSH = new TextEncoder().encode("0000");
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function pktLine(data: string | Uint8Array): Uint8Array {
  const payload = typeof data === "string" ? encoder.encode(data) : data;
  if (payload.length + 4 > MAX_PACKET)
    throw new GitProtocolError("pkt-line too large");
  const result = new Uint8Array(payload.length + 4);
  result.set(encoder.encode(result.length.toString(16).padStart(4, "0")));
  result.set(payload, 4);
  return result;
}

export function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(
    chunks.reduce((total, chunk) => total + chunk.length, 0),
  );
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

export function* sideBand(
  channel: 1 | 2 | 3,
  data: Uint8Array,
): Generator<Uint8Array> {
  for (let offset = 0; offset < data.length; offset += MAX_PACKET - 5) {
    const chunk = data.subarray(offset, offset + MAX_PACKET - 5);
    const payload = new Uint8Array(chunk.length + 1);
    payload[0] = channel;
    payload.set(chunk, 1);
    yield pktLine(payload);
  }
}

export function packetText(packet: Uint8Array): string {
  try {
    return decoder.decode(packet).replace(/\n$/, "");
  } catch {
    throw new GitProtocolError("invalid UTF-8 in command");
  }
}

// A single reader owns the request. Command parsing never buffers the pack.
export class PacketReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private chunk: Uint8Array = new Uint8Array();
  private offset = 0;
  private ended = false;
  private transferred = false;
  private commandBytes = 0;

  constructor(body: ReadableStream<Uint8Array> | null) {
    this.reader = (
      body ??
      new ReadableStream<Uint8Array>({
        start(c) {
          c.close();
        },
      })
    ).getReader();
  }

  private async exact(length: number): Promise<Uint8Array | null> {
    const result = new Uint8Array(length);
    let used = 0;
    while (used < length) {
      if (this.offset === this.chunk.length) {
        const next = await this.reader.read();
        if (next.done) {
          this.ended = true;
          if (used === 0) return null;
          throw new GitProtocolError("truncated pkt-line");
        }
        this.chunk = next.value;
        this.offset = 0;
        if (this.chunk.length === 0) continue;
      }
      const n = Math.min(length - used, this.chunk.length - this.offset);
      result.set(this.chunk.subarray(this.offset, this.offset + n), used);
      used += n;
      this.offset += n;
    }
    return result;
  }

  async read(): Promise<Uint8Array | "flush" | null> {
    if (this.transferred)
      throw new GitProtocolError("request stream already transferred");
    if (this.ended) return null;
    const header = await this.exact(4);
    if (header === null) return null;
    const text = String.fromCharCode(...header);
    if (!/^[0-9a-fA-F]{4}$/.test(text))
      throw new GitProtocolError("invalid pkt-line length");
    const length = Number.parseInt(text, 16);
    this.commandBytes += Math.max(length, 4);
    if (this.commandBytes > 1024 * 1024)
      throw new GitProtocolError("command section exceeds 1 MiB");
    if (length === 0) return "flush";
    if (length < 4 || length > MAX_PACKET)
      throw new GitProtocolError("invalid pkt-line length");
    const payload = await this.exact(length - 4);
    if (payload === null) throw new GitProtocolError("truncated pkt-line");
    return payload;
  }

  remainder(): ReadableStream<Uint8Array> {
    if (this.transferred)
      throw new GitProtocolError("request stream already transferred");
    this.transferred = true;
    return new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          if (this.offset < this.chunk.length) {
            controller.enqueue(this.chunk.subarray(this.offset));
            this.offset = this.chunk.length;
            return;
          }
          const next = await this.reader.read();
          if (next.done) {
            controller.close();
            this.reader.releaseLock();
          } else controller.enqueue(next.value);
        },
        cancel: async () => {
          await this.cancel();
        },
      },
      { highWaterMark: 0 },
    );
  }

  async cancel(): Promise<void> {
    try {
      await this.reader.cancel();
    } catch {
      /* The consumer may already have closed. */
    }
    try {
      this.reader.releaseLock();
    } catch {
      /* A pending read owns the lock. */
    }
  }
}
