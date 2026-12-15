// SPDX-License-Identifier: Apache-2.0
// Trang tối thiểu như Studio sẽ dựng: main nhập `hub-model` (tải vào cache) và tạo policy.worker thật;
// `link` (bộ chuyển ở control.worker) nhập ở đây để kiểm nó cũng không kéo ORT.
import { downloadModelToCache } from '../../src/hub-model.ts';
import { PolicyLinkRuntime } from '../../src/link/index.ts';

export const worker = new Worker(new URL('../../src/worker/policy.worker.ts', import.meta.url), {
  type: 'module',
  name: 'policy.worker',
});
export const entries = [downloadModelToCache, PolicyLinkRuntime];
