// SPDX-License-Identifier: Apache-2.0
// @faibotic/feetech: driver STS3215. PING/READ/WRITE/SYNC_READ/SYNC_WRITE, thời hạn, retry ≤ 3,
// chặn ghi chỉ-đọc phía host, mã lỗi `bus.*`.
export { MAX_RETRIES, StsBus, type CallOptions, type StsBusOptions } from './bus.ts';
export {
  decodeValue,
  encodeInstruction,
  encodeValue,
  MAX_PACKET_LEN,
  StatusParser,
  type StatusPacket,
} from './packet.ts';
export { assertWritable, BusError, statusErrorCode } from './status.ts';
