// SPDX-License-Identifier: Apache-2.0
// WP-505 rollout trên twin bằng runtime thật (`@faibotic/runtime/worker`): policy.worker chạy ORT WebGPU trên model
// tí hon, control.worker nhận cổng policy và cổng camera do main trao, ảnh lấy từ camera.worker (C8 `image`).
// Cùng các ca với runtime giả (`e2e/rollout-cases.ts`).
import { rolloutTests } from './rollout-cases.ts';

rolloutTests('runtime thật');
