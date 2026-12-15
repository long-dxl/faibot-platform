// SPDX-License-Identifier: Apache-2.0
// Host tối giản cho test M1 ảo: gửi gói qua `SerialPeer` của bus ảo ở mức byte, gom gói trả lời.
import { BROADCAST_ID, buildPacket, INST, PacketParser, type VirtualStsBus } from '../src/index.ts';

/** Gói trả lời của một servo. */
export interface Reply {
  readonly error: number;
  readonly data: Uint8Array;
}

/** Gửi một gói, đọc tới khi đủ `want` gói trả lời hoặc hết `timeoutMs` (đồng hồ của bus). */
export async function transact(
  bus: VirtualStsBus,
  pkt: Uint8Array,
  want: number,
  timeoutMs = 20,
): Promise<Map<number, Reply>> {
  const parser = new PacketParser();
  const out = new Map<number, Reply>();
  bus.hostWrite(pkt);
  const end = bus.now() + timeoutMs;
  while (out.size < want && bus.now() < end) {
    await bus.waitReadable(end - bus.now());
    for (const p of parser.push(bus.hostRead(4096))) {
      if (p.ok) out.set(p.id, { error: p.head, data: p.params });
    }
  }
  return out;
}

/** SYNC_READ `length` byte từ `address` của các ID. */
export function syncRead(
  bus: VirtualStsBus,
  address: number,
  length: number,
  ids: readonly number[],
): Promise<Map<number, Reply>> {
  return transact(
    bus,
    buildPacket(BROADCAST_ID, INST.SYNC_READ, [address, length, ...ids]),
    ids.length,
  );
}

/** SYNC_WRITE một giá trị `length` byte (little-endian) cho từng ID; không có gói trả lời. */
export function syncWrite(
  bus: VirtualStsBus,
  address: number,
  length: 1 | 2,
  values: Readonly<Record<number, number>>,
): void {
  const params: number[] = [address, length];
  for (const [k, v] of Object.entries(values)) {
    params.push(Number(k), v & 0xff);
    if (length === 2) params.push((v >> 8) & 0xff);
  }
  bus.hostWrite(buildPacket(BROADCAST_ID, INST.SYNC_WRITE, params));
}

/** Số 16 bit little-endian. */
export function u16(d: Uint8Array, at = 0): number {
  return d[at]! | (d[at + 1]! << 8);
}
