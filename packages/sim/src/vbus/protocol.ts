// SPDX-License-Identifier: Apache-2.0
// Gói tin Feetech SCS/STS (scservo_sdk protocol_packet_handler.py):
//   FF FF | ID | LEN | INSTR hoặc ERROR | tham số… | CHK, với LEN = số tham số + 2,
//   CHK = bù bit của tổng các byte từ ID tới hết tham số, lấy 8 bit thấp.
// Mã hoá sign-magnitude theo lerobot 0.6.1 encoding_utils.py.

/** Mã lệnh (scservo_def.py). */
export const INST = {
  PING: 0x01,
  READ: 0x02,
  WRITE: 0x03,
  REG_WRITE: 0x04,
  ACTION: 0x05,
  SYNC_READ: 0x82,
  SYNC_WRITE: 0x83,
} as const;

/** ID quảng bá: thiết bị không trả lời. */
export const BROADCAST_ID = 0xfe;

/** Checksum của gói: `bytes` là phần từ ID tới hết tham số. */
export function checksum(bytes: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < bytes.length; i++) s += bytes[i]!;
  return ~s & 0xff;
}

/** Đóng một gói (lệnh hoặc trạng thái): `head` là mã lệnh hoặc byte lỗi. */
export function buildPacket(id: number, head: number, params: ArrayLike<number> = []): Uint8Array {
  const out = new Uint8Array(params.length + 6);
  out[0] = 0xff;
  out[1] = 0xff;
  out[2] = id;
  out[3] = params.length + 2;
  out[4] = head;
  for (let i = 0; i < params.length; i++) out[5 + i] = params[i]!;
  out[out.length - 1] = checksum(out.subarray(2, out.length - 1));
  return out;
}

/** Mã hoá sign-magnitude như `encode_sign_magnitude` của LeRobot; vượt biên thì ném lỗi. */
export function encodeSignMagnitude(value: number, signBit: number): number {
  const maxMagnitude = (1 << signBit) - 1;
  const magnitude = Math.abs(value);
  if (magnitude > maxMagnitude) {
    throw new RangeError(`Magnitude ${magnitude} exceeds ${maxMagnitude} (max for ${signBit})`);
  }
  return ((value < 0 ? 1 : 0) << signBit) | magnitude;
}

/** Giải mã sign-magnitude như `decode_sign_magnitude` của LeRobot. */
export function decodeSignMagnitude(encoded: number, signBit: number): number {
  const direction = (encoded >> signBit) & 1;
  const magnitude = encoded & ((1 << signBit) - 1);
  return direction ? -magnitude : magnitude;
}

/** Một gói đã tách khỏi luồng byte. */
export interface ParsedPacket {
  readonly id: number;
  /** Mã lệnh (gói lệnh) hoặc byte lỗi (gói trạng thái). */
  readonly head: number;
  readonly params: Uint8Array;
  /** Toàn bộ byte của gói, gồm header và checksum. */
  readonly raw: Uint8Array;
  /** `false` khi checksum sai: gói bị đánh dấu hỏng. */
  readonly ok: boolean;
}

/** Gom byte theo luồng, tìm header FF FF, kiểm độ dài và checksum. Dùng được cho cả hai chiều. */
export class PacketParser {
  private buf: number[] = [];
  /** Số byte rác đã bỏ khi tìm header. */
  garbageBytes = 0;

  /** Đưa byte vào; trả mọi gói hoàn chỉnh tách được (kể cả gói sai checksum, có `ok: false`). */
  push(bytes: ArrayLike<number>): ParsedPacket[] {
    for (let i = 0; i < bytes.length; i++) this.buf.push(bytes[i]!);
    const out: ParsedPacket[] = [];
    for (;;) {
      const start = this.findHeader();
      if (start < 0) break;
      if (start > 0) {
        this.garbageBytes += start;
        this.buf.splice(0, start);
      }
      if (this.buf.length < 4) break;
      const len = this.buf[3]!;
      if (len < 2 || this.buf[2] === 0xff) {
        // độ dài hoặc ID không hợp lệ: bỏ một byte rồi tìm header tiếp
        this.garbageBytes += 1;
        this.buf.splice(0, 1);
        continue;
      }
      const total = len + 4;
      if (this.buf.length < total) break;
      const raw = Uint8Array.from(this.buf.splice(0, total));
      const ok = checksum(raw.subarray(2, total - 1)) === raw[total - 1];
      out.push({ id: raw[2]!, head: raw[4]!, params: raw.slice(5, total - 1), raw, ok });
    }
    return out;
  }

  /** Số byte đang chờ đủ gói. */
  get pending(): number {
    return this.buf.length;
  }

  private findHeader(): number {
    for (let i = 0; i + 1 < this.buf.length; i++) {
      if (this.buf[i] === 0xff && this.buf[i + 1] === 0xff) return i;
    }
    // giữ lại byte FF cuối (có thể là nửa đầu header)
    if (this.buf.length > 0) {
      const keep = this.buf[this.buf.length - 1] === 0xff ? 1 : 0;
      const drop = this.buf.length - keep;
      if (drop > 0) {
        this.garbageBytes += drop;
        this.buf.splice(0, drop);
      }
    }
    return this.buf.length >= 2 ? 0 : -1;
  }
}
