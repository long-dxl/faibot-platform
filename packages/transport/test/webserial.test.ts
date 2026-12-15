// SPDX-License-Identifier: Apache-2.0
// T0.9 (phần transport): lớp vỏ WebSerial kiểm bằng cổng giả dựng từ Web Streams; không mở cổng thật.
import { describe, expect, it } from 'vitest';
import { WebSerialTransport, type WebSerialPortLike } from '../src/index.ts';

class StreamPort implements WebSerialPortLike {
  readable: ReadableStream<Uint8Array> | null = null;
  writable: WritableStream<Uint8Array> | null = null;
  opened: { baudRate: number } | null = null;
  closed = false;
  sent: number[][] = [];
  private ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;

  open(o: { baudRate: number }): Promise<void> {
    this.opened = o;
    this.readable = new ReadableStream<Uint8Array>({
      start: (c) => {
        this.ctrl = c;
      },
    });
    this.writable = new WritableStream<Uint8Array>({
      write: (chunk) => {
        this.sent.push([...chunk]);
      },
    });
    return Promise.resolve();
  }
  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
  push(bytes: number[]) {
    this.ctrl!.enqueue(Uint8Array.from(bytes));
  }
  unplug() {
    this.ctrl!.close();
  }
}

describe('T0.9 transport.webserial', () => {
  it('webserial.rw: mở đúng baud, ghi tới cổng, đọc theo maxBytes', async () => {
    const port = new StreamPort();
    const t = new WebSerialTransport(port);
    await t.open({ baudRate: 1_000_000 });
    expect(port.opened).toMatchObject({ baudRate: 1_000_000 });
    await t.write(Uint8Array.from([0xff, 0xff, 1, 2, 1, 0xfb]));
    expect(port.sent).toEqual([[0xff, 0xff, 1, 2, 1, 0xfb]]);
    port.push([1, 2, 3, 4, 5]);
    expect([...(await t.read(3, 50))]).toEqual([1, 2, 3]);
    expect([...(await t.read(8, 50))]).toEqual([4, 5]);
    await t.close();
    expect(port.closed).toBe(true);
  });

  it('webserial.timeout: hết giờ trả rỗng; byte tới sau đó vẫn đọc được ở lần sau', async () => {
    const port = new StreamPort();
    const t = new WebSerialTransport(port);
    await t.open({ baudRate: 1_000_000 });
    const t0 = performance.now();
    expect(await t.read(8, 20)).toHaveLength(0);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(15);
    port.push([7]);
    expect([...(await t.read(8, 50))]).toEqual([7]);
    await t.close();
  });

  it('webserial.discardInput: bỏ byte tồn; rút cáp thì ném bus.disconnected', async () => {
    const port = new StreamPort();
    const t = new WebSerialTransport(port);
    await t.open({ baudRate: 1_000_000 });
    port.push([1, 2]);
    await new Promise((r) => setTimeout(r, 1));
    await t.discardInput();
    expect(await t.read(8, 5)).toHaveLength(0);
    port.unplug();
    await expect(t.read(8, 50)).rejects.toMatchObject({ code: 'bus.disconnected' });
    await t.close();
  });
});
