// SPDX-License-Identifier: Apache-2.0
// Điểm vào duy nhất của @faibotic/contracts: chỉ xuất lại, không khai báo gì ở đây.
// Mỗi lane giữ file của mình trong src/<lane>/; mọi thay đổi cần người duyệt kỹ thuật.
//   infra:  infra/rpc.ts (C6), infra/errors.ts (C7), infra/train.ts (C12), infra/bridge.ts (C13)
//   driver: driver/{transport,feetech,hal,runtime,record-link,errors}.ts (C1, C2, C4, C5)
//   data:   data/calibration.ts (C3), data/dataset.ts (C9), data/hub.ts (C10), data/policy.ts (C11),
//           data/policy-link.ts (cổng policy của C11)
//   ui:     ui/camera.ts (C8)
// Thêm dòng `export * from './<lane>/<file>.ts';` khi file của lane được duyệt.

export * from './data/calibration.ts';
export * from './data/dataset.ts';
export * from './data/hub.ts';
export * from './data/policy.ts';
export * from './data/policy-link.ts';
export * from './driver/errors.ts';
export * from './driver/feetech.ts';
export * from './driver/hal.ts';
export * from './driver/record-link.ts';
export * from './driver/runtime.ts';
export * from './driver/transport.ts';
export * from './infra/bridge.ts';
export * from './infra/errors.ts';
export * from './infra/rpc.ts';
export * from './infra/train.ts';
export * from './ui/camera.ts';
