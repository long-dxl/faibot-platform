// SPDX-License-Identifier: Apache-2.0
// WebSerialTransport: lớp vỏ quanh `SerialPort` của Web Serial API, chạy được trong Dedicated Worker.
// GĐ0 chỉ kiểm bằng cổng giả dựng từ ReadableStream/WritableStream; chưa mở cổng thật nào.
import type { SerialOpenOptions, SerialTransport } from '@faibotic/contracts';
import { TransportError } from './errors.ts';

/**
 * Phần của `SerialPort` (Web Serial API) mà transport dùng. Kiểu DOM chuẩn của TypeScript chưa có
 * Web Serial, nên khai báo tối thiểu ở đây; `SerialPort` thật của Chrome khớp cấu trúc này.
 */
export interface WebSerialPortLike {
  open(options: {
    baudRate: number;
    dataBits?: number;
    stopBits?: number;
    parity?: 'none' | 'even' | 'odd';
    bufferSize?: number;
    flowControl?: 'none' | 'hardware';
  }): Promise<void>;
  close(): Promise<void>;
  readonly readable: ReadableStream<Uint8Array> | null;
  readonly writable: WritableStream<Uint8Array> | null;
}

type ReadResult = ReadableStreamReadResult<Uint8Array>;

/** Transport thật qua WebSerial. Một lần `read` đang chờ được giữ lại cho lần sau khi hết giờ. */
export class WebSerialTransport implements SerialTransport {
  readonly kind = 'webserial' as const;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private pending: Promise<ReadResult> | null = null;
  private buffer: Uint8Array = new Uint8Array(0);
  private lost = false;

  constructor(private readonly port: WebSerialPortLike) {}

  async open(o: SerialOpenOptions): Promise<void> {
    if (this.reader) throw new TransportError('bus.port_closed', 'cổng đã mở');
    await this.port.open({ baudRate: o.baudRate, dataBits: 8, stopBits: 1, parity: 'none' });
    const { readable, writable } = this.port;
    if (!readable || !writable) throw new TransportError('bus.disconnected', 'cổng không có luồng');
    this.reader = readable.getReader();
    this.writer = writable.getWriter();
    this.lost = false;
  }

  async write(bytes: Uint8Array): Promise<void> {
    const w = this.writer;
    if (!w) throw new TransportError('bus.port_closed', 'cổng chưa mở');
    if (this.lost) throw new TransportError('bus.disconnected', 'thiết bị đã ngắt');
    try {
      await w.write(bytes.slice());
    } catch {
      // Chrome báo NetworkError khi rút cáp giữa lúc ghi
      this.lost = true;
      throw new TransportError('bus.disconnected', 'thiết bị đã ngắt khi ghi');
    }
  }

  async read(maxBytes: number, timeoutMs: number): Promise<Uint8Array> {
    const r = this.reader;
    if (!r) throw new TransportError('bus.port_closed', 'cổng chưa mở');
    if (this.buffer.length > 0) return this.take(maxBytes);
    if (this.lost) throw new TransportError('bus.disconnected', 'thiết bị đã ngắt');
    this.pending ??= r.read();
    let res: ReadResult | null;
    try {
      res = await raceTimeout(this.pending, timeoutMs);
    } catch {
      // luồng đọc báo lỗi (NetworkError khi rút cáp)
      this.pending = null;
      this.lost = true;
      throw new TransportError('bus.disconnected', 'thiết bị đã ngắt');
    }
    if (res === null) return new Uint8Array(0);
    this.pending = null;
    if (res.done) {
      this.lost = true;
      throw new TransportError('bus.disconnected', 'thiết bị đã ngắt');
    }
    this.buffer = res.value;
    return this.take(maxBytes);
  }

  /** Bỏ byte đã nhận chưa đọc, kể cả đoạn đã tới sẵn trong lần đọc đang chờ (lựa chọn Faibotic, xem C1). */
  async discardInput(): Promise<void> {
    if (!this.reader) throw new TransportError('bus.port_closed', 'cổng chưa mở');
    this.buffer = new Uint8Array(0);
    if (this.lost) return;
    this.pending ??= this.reader.read();
    while (this.pending !== null) {
      const res = await raceTimeout(this.pending, 0).catch(() => {
        this.lost = true;
        return null;
      });
      if (res === null) {
        if (this.lost) this.pending = null;
        break;
      }
      this.pending = null;
      if (res.done) {
        this.lost = true;
        break;
      }
      this.pending = this.reader.read();
    }
  }

  async close(): Promise<void> {
    const r = this.reader;
    const w = this.writer;
    if (!r || !w) return;
    this.reader = null;
    this.writer = null;
    this.pending = null;
    this.buffer = new Uint8Array(0);
    await r.cancel().catch(() => undefined);
    r.releaseLock();
    await w.close().catch(() => undefined);
    w.releaseLock();
    await this.port.close();
  }

  private take(maxBytes: number): Uint8Array {
    const n = Math.min(maxBytes, this.buffer.length);
    const out = this.buffer.slice(0, n);
    this.buffer = this.buffer.slice(n);
    return out;
  }
}

/** Chờ `p` tối đa `ms`; hết giờ thì `null` (p vẫn chạy tiếp, giữ lại cho lần sau). */
async function raceTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, ms));
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
