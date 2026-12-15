// SPDX-License-Identifier: Apache-2.0
// FakeSerialTransport: SerialTransport nối với một SerialPeer (thường là VirtualStsBus của @faibotic/sim)
// qua tiêm phụ thuộc. Thời gian lấy theo đồng hồ của peer, nên với đồng hồ giả thì test tất định.
import type { SerialOpenOptions, SerialPeer, SerialTransport } from '@faibotic/contracts';
import { TransportError } from './errors.ts';

/** Chế độ bất đồng bộ: `discardInput` và `write` trễ như cổng thật; các lần ghi giữ thứ tự (như `WritableStream`). */
export interface FakeTransportAsyncOptions {
  /** Trễ mỗi lần `discardInput`/`write` (ms). */
  readonly delayMs: number;
  /** Cách chờ, cùng đồng hồ với peer (đồng hồ giả: `clock.sleep`). Mặc định `setTimeout`. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Tuỳ chọn của `FakeSerialTransport`. */
export interface FakeSerialTransportOptions {
  /** Bật chế độ bất đồng bộ; mặc định byte tới peer ngay trong lần gọi. */
  readonly async?: FakeTransportAsyncOptions;
}

/**
 * Transport giả: byte đi thẳng tới peer, đọc theo đồng hồ của peer. Peer ném lỗi có `code: 'bus.disconnected'`
 * (rút USB ảo) thì transport ném `TransportError('bus.disconnected')` và giữ trạng thái mất kết nối tới khi
 * `close` rồi `open` lại.
 */
export class FakeSerialTransport implements SerialTransport {
  readonly kind = 'fake' as const;
  private opened = false;
  private lost = false;
  private baud = 0;
  private readonly peer: SerialPeer;
  private readonly asyncOpts: FakeTransportAsyncOptions | null;
  /** Hàng đợi ghi (chế độ bất đồng bộ): lần ghi sau ra dây sau lần ghi trước. */
  private queue: Promise<void> = Promise.resolve();

  constructor(peer: SerialPeer, o: FakeSerialTransportOptions = {}) {
    this.peer = peer;
    this.asyncOpts = o.async ?? null;
  }

  private delay(): Promise<void> {
    const a = this.asyncOpts;
    if (!a) return Promise.resolve();
    return a.sleep
      ? a.sleep(a.delayMs)
      : new Promise((resolve) => setTimeout(resolve, Math.max(0, a.delayMs)));
  }

  /** Baud đã mở (0 khi chưa mở). */
  get baudRate(): number {
    return this.baud;
  }

  open(o: SerialOpenOptions): Promise<void> {
    if (this.opened) return Promise.reject(new TransportError('bus.port_closed', 'cổng đã mở'));
    this.opened = true;
    this.baud = o.baudRate;
    return Promise.resolve();
  }

  async write(bytes: Uint8Array): Promise<void> {
    this.check();
    const data = bytes.slice();
    if (!this.asyncOpts) {
      await this.guard(() => this.peer.hostWrite(data));
      return;
    }
    const done = this.queue.then(async () => {
      await this.delay();
      this.check();
      await this.guard(() => this.peer.hostWrite(data));
    });
    this.queue = done.catch(() => undefined);
    await done;
  }

  async read(maxBytes: number, timeoutMs: number): Promise<Uint8Array> {
    this.check();
    const deadline = this.peer.now() + Math.max(0, timeoutMs);
    for (;;) {
      const got = await this.guard(() => this.peer.hostRead(maxBytes));
      if (got.length > 0) return got;
      const before = this.peer.now();
      const remaining = deadline - before;
      if (remaining <= 0) return new Uint8Array(0);
      await this.guard(() => this.peer.waitReadable(remaining));
      this.check();
      // peer không tua đồng hồ (ví dụ bị dừng): đọc lần cuối rồi trả, không quay vòng mãi
      if (this.peer.now() === before) return this.guard(() => this.peer.hostRead(maxBytes));
    }
  }

  async discardInput(): Promise<void> {
    this.check();
    await this.delay();
    this.check();
    await this.guard(() => this.peer.hostDiscard());
  }

  close(): Promise<void> {
    this.opened = false;
    this.lost = false;
    return Promise.resolve();
  }

  private check(): void {
    if (!this.opened) throw this.closedError();
    if (this.lost) throw new TransportError('bus.disconnected', 'thiết bị đã ngắt');
  }

  /** Gọi peer; lỗi rút USB của peer đổi sang `bus.disconnected`. */
  private async guard<T>(fn: () => T | Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if ((e as { code?: unknown } | null)?.code === 'bus.disconnected') {
        this.lost = true;
        throw new TransportError('bus.disconnected', 'thiết bị đã ngắt');
      }
      throw e;
    }
  }

  private closedError(): TransportError {
    return new TransportError('bus.port_closed', 'cổng chưa mở');
  }
}
