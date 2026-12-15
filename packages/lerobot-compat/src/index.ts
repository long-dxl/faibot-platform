// SPDX-License-Identifier: Apache-2.0
// Lớp tương thích LeRobot. Mỗi bản LeRobot là một adapter; hiện chỉ có 0.6.1 (ADR 0002).
// Writer dataset v3 có đường xuất riêng `@faibotic/lerobot-compat/dataset-v3` (kéo flechette, cần
// parquet-wasm): chỉ recorder.worker nhập, tải lười; main và control.worker chỉ nhập đường này.
export * as v0_6_1 from './v0_6_1/index.ts';
