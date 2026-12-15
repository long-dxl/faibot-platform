// SPDX-License-Identifier: Apache-2.0
// @faibotic/transport: SerialTransport thật (WebSerial) và giả (nối SerialPeer qua tiêm phụ thuộc).
export type {
  SerialOpenOptions,
  SerialPeer,
  SerialTransport,
  TransportKind,
} from '@faibotic/contracts';
export { TransportError, type TransportErrorCode } from './errors.ts';
export {
  FakeSerialTransport,
  type FakeSerialTransportOptions,
  type FakeTransportAsyncOptions,
} from './fake.ts';
export { WebSerialTransport, type WebSerialPortLike } from './webserial.ts';
