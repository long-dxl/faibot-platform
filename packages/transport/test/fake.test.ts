// SPDX-License-Identifier: Apache-2.0
// T0.9 (phần transport): FakeSerialTransport đọc theo đồng hồ của peer, hết giờ trả rỗng đúng hạn,
// đọc được gói bị chia đoạn. Peer ở đây là bản kịch bản, không dùng @faibotic/sim (chiều phụ thuộc).
import { describe, expect, it } from 'vitest';
import { FakeSerialTransport, TransportError, type SerialPeer } from '../src/index.ts';

/** Peer kịch bản: mỗi đoạn byte tới vào một thời điểm; đồng hồ giả tua khi chờ. */
class ScriptedPeer implements SerialPeer {
  t = 0;
  written: number[][] = [];
  constructor(private segments: { at: number; bytes: number[] }[]) {}
  hostWrite(bytes: Uint8Array): void {
    this.written.push([...bytes]);
  }
  hostRead(maxBytes: number): Uint8Array {
    const s = this.segments[0];
    if (!s || s.at > this.t || maxBytes <= 0) return new Uint8Array(0);
    const out = s.bytes.slice(0, maxBytes);
    s.bytes = s.bytes.slice(out.length);
    if (s.bytes.length === 0) this.segments.shift();
    return Uint8Array.from(out);
  }
  hostDiscard(): void {
    this.segments = this.segments.filter((s) => s.at > this.t);
  }
  waitReadable(ms: number): Promise<void> {
    const next = this.segments[0]?.at ?? Infinity;
    this.t = Math.min(this.t + ms, Math.max(this.t, next));
    return Promise.resolve();
  }
  now(): number {
    return this.t;
  }
}

describe('T0.9 transport.fake', () => {
  it('transport.timeout: không có byte thì read trả rỗng đúng hạn theo đồng hồ peer', async () => {
    const peer = new ScriptedPeer([]);
    const t = new FakeSerialTransport(peer);
    await t.open({ baudRate: 1_000_000 });
    expect(t.baudRate).toBe(1_000_000);
    const got = await t.read(16, 25);
    expect(got).toHaveLength(0);
    expect(peer.now()).toBe(25);
  });

  it('transport.wait: byte tới giữa chừng thì trả ngay lúc đó, không chờ hết hạn', async () => {
    const peer = new ScriptedPeer([{ at: 3.5, bytes: [1, 2, 3] }]);
    const t = new FakeSerialTransport(peer);
    await t.open({ baudRate: 1_000_000 });
    expect([...(await t.read(16, 1000))]).toEqual([1, 2, 3]);
    expect(peer.now()).toBe(3.5);
  });

  it('transport.chunked: mỗi lần read trả một đoạn; ghép lại đủ gói; maxBytes được tôn trọng', async () => {
    const peer = new ScriptedPeer([
      { at: 1, bytes: [0xff, 0xff] },
      { at: 1, bytes: [1, 2, 0] },
      { at: 2, bytes: [0xfc] },
    ]);
    const t = new FakeSerialTransport(peer);
    await t.open({ baudRate: 1_000_000 });
    const parts: number[][] = [];
    for (;;) {
      const b = await t.read(2, 10);
      if (b.length === 0) break;
      parts.push([...b]);
    }
    expect(parts).toEqual([[0xff, 0xff], [1, 2], [0], [0xfc]]);
  });

  it('transport.discardInput: bỏ byte đã tới chưa đọc; write chuyển bản sao tới peer', async () => {
    const peer = new ScriptedPeer([{ at: 0, bytes: [9, 9] }]);
    const t = new FakeSerialTransport(peer);
    await t.open({ baudRate: 1_000_000 });
    await t.discardInput();
    expect(await t.read(8, 5)).toHaveLength(0);
    const buf = Uint8Array.from([1, 2]);
    await t.write(buf);
    buf[0] = 7;
    expect(peer.written).toEqual([[1, 2]]);
  });

  it('transport.closed: dùng khi chưa mở hoặc đã đóng thì ném bus.port_closed', async () => {
    const t = new FakeSerialTransport(new ScriptedPeer([]));
    await expect(t.write(new Uint8Array(1))).rejects.toMatchObject({ code: 'bus.port_closed' });
    await t.open({ baudRate: 1_000_000 });
    await expect(t.open({ baudRate: 1_000_000 })).rejects.toBeInstanceOf(TransportError);
    await t.close();
    await expect(t.read(1, 1)).rejects.toMatchObject({ code: 'bus.port_closed' });
  });
});

describe('FakeSerialTransport bất đồng bộ', () => {
  it('fake.async: write và discardInput trễ theo đồng hồ; các lần ghi giữ thứ tự', async () => {
    const got: number[][] = [];
    let t = 0;
    const peer = {
      hostWrite: (b: Uint8Array) => got.push([...b, t]),
      hostRead: () => new Uint8Array(0),
      hostDiscard: () => undefined,
      waitReadable: () => Promise.resolve(),
      now: () => t,
    };
    const sleep = (ms: number) => {
      t += ms;
      return Promise.resolve();
    };
    const tr = new FakeSerialTransport(peer, { async: { delayMs: 2, sleep } });
    await tr.open({ baudRate: 1_000_000 });
    const a = tr.write(Uint8Array.of(1));
    const b = tr.write(Uint8Array.of(2));
    expect(got).toEqual([]);
    await Promise.all([a, b]);
    expect(got).toEqual([
      [1, 2],
      [2, 4],
    ]);
    await tr.discardInput();
    expect(t).toBe(6);
  });
});
