// SPDX-License-Identifier: Apache-2.0
// control.worker chạy bản giả `FakeRuntime` (robot ảo trong bộ nhớ, không có HAL hay bus). Chỉ dựng khi build
// với `VITE_STUDIO_RUNTIME=fake`: để thử giao diện khi runtime thật chưa có hoặc đang lỗi.
import type { Endpoint } from '../endpoint.ts';
import { serveControl } from '../control-host.ts';
import { FakeRuntime } from '../fake-runtime.ts';
import { isM1LiteVariantMessage, type M1LiteVariantMessage } from './variant.ts';

let runtime: FakeRuntime | null = null;
let pending: M1LiteVariantMessage | null = null;

// Biến thể Faibot M1 bản gọn giả (cấu hình servo, có trần đế) do main gửi trước mọi lời gọi RPC.
self.addEventListener('message', (ev: MessageEvent<unknown>) => {
  if (!isM1LiteVariantMessage(ev.data)) return;
  if (runtime) runtime.setM1LiteVariant(ev.data.variant);
  else pending = ev.data;
});

serveControl(self as unknown as Endpoint, ({ emit }) => {
  runtime = new FakeRuntime(emit);
  if (pending) runtime.setM1LiteVariant(pending.variant);
  return runtime;
});
