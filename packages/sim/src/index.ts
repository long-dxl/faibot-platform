// SPDX-License-Identifier: Apache-2.0
// @faibotic/sim: giả lập khi chưa có kit. Bus servo ảo (cài SerialPeer của C1), camera giả,
// cảnh bàn SO-101 (F012) chạy được trong Node, digital twin SO-101 (VirtualArm, VirtualRig), tay giả 7 khớp hai bus (VirtualFake7),
// Faibot M1 ảo 20 servo (VirtualM1), Faibot M1 bản gọn ảo theo file cấu hình servo (VirtualM1Lite).
export { ManualClock, RealClock, type Clock, type ManualClockOptions } from './clock.ts';
export {
  VirtualStsBus,
  VBUS_ERRBIT_ACCESS,
  PeerDisconnectedError,
  type ChunkingOptions,
  type ReceivedRecord,
  type ServoCondition,
  type VbusRequest,
  type VirtualStsBusOptions,
  type WireRecord,
} from './vbus/bus.ts';
export { applyPose, scenarioDriver, type CalibrationScenario, type Pose } from './vbus/scenario.ts';
export {
  VirtualServo,
  VSTS_EEPROM_END,
  type ServoDynamicsOptions,
  type VirtualServoOptions,
} from './vbus/servo.ts';
export * from './twin/index.ts';
export {
  FAKE7_LAYOUT,
  VirtualFake7,
  type Fake7Bus,
  type Fake7Joint,
  type VirtualFake7Options,
} from './fake7/index.ts';
export * from './m1/index.ts';
export * from './m1lite/index.ts';
export { M1_ROBOT_TYPE } from './twin/rig.ts';
export {
  applyRegisters,
  snapshotRegisters,
  type RegisterInit,
  type ServoSnapshot,
} from './vbus/state.ts';
export {
  FaultInjector,
  type FaultEvent,
  type FaultKind,
  type FaultRule,
  type PickedFault,
} from './vbus/faults.ts';
export {
  INST,
  BROADCAST_ID,
  buildPacket,
  checksum,
  decodeSignMagnitude,
  encodeSignMagnitude,
  PacketParser,
  type ParsedPacket,
} from './vbus/protocol.ts';
export { VSTS_TABLE, type VRegName, type VRegister } from './vbus/table.ts';
export {
  FakeCamera,
  renderFrame,
  decodeFrameIndex,
  toVideoFrame,
  BARCODE_BITS,
  type FakeCameraOptions,
  type FakeFrame,
} from './camera/fake-camera.ts';
export * as tabletop from './tabletop/index.ts';
export { mulberry32 } from './tabletop/scene.ts';
