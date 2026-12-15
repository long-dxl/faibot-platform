// SPDX-License-Identifier: Apache-2.0
// Client policy-bridge (C11 `PolicyRuntime` qua giao thức C13).
export {
  BRIDGE_CONNECT_SRC_DEFAULT,
  checkBridgeUrl,
  isBridgeUrl,
  type BridgeUrlProblem,
  type BridgeUrlRejectReason,
} from './bridge-url.ts';
export { PolicyError } from './errors.ts';
export {
  defaultEncoder,
  encodePng,
  encodeRaw,
  jpegEncoder,
  type ImageEncoder,
} from './image-encoder.ts';
export {
  BridgeProtocolError,
  decodeBinary,
  decodeText,
  encodeActions,
  encodeObs,
  encodeText,
  type ActionsMessage,
  type EncodedImage,
  type ObsMessage,
} from './protocol.ts';
export {
  RemotePolicyRuntime,
  checkObservation,
  type ConnectionEvent,
  type RemoteCredentials,
  type RemotePolicyOptions,
} from './remote-policy-runtime.ts';
export {
  webSocketFactory,
  type BridgeSocket,
  type BridgeSocketHandlers,
  type SocketFactory,
} from './socket.ts';
