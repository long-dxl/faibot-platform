// SPDX-License-Identifier: Apache-2.0
// Mở control.worker và trả client RPC có kiểu.
import PolicyWorker from '@faibotic/policy/policy.worker?worker';
import { cameras } from '../camera/pipeline.ts';
import { watchRecorder } from '../recorder/watch.ts';
import type { RecorderInit, RecordLinkInit } from '../recorder/protocol.ts';
import { spawnControlWorker } from './control-spawn.ts';
import { connectCamera, policyLinks, type PolicyLinks } from './policy-links.ts';
import { createControlClient, type ControlClient } from './control-rpc.ts';

export type { ControlClient };

/** Runtime trong worker: `real` (gói runtime, mặc định) hay `fake` (bản giả của Platform), chọn lúc build. */
export const STUDIO_RUNTIME: 'real' | 'fake' =
  import.meta.env.VITE_STUDIO_RUNTIME === 'fake' ? 'fake' : 'real';

/**
 * Tạo recorder.worker và hai cổng (WP-308a, PLAN 3.7 mục 1): cổng ghi control ↔ recorder, cổng camera
 * recorder ↔ camera. Main chỉ trao cổng rồi đứng ngoài; không chuyển mẫu hay khung nào.
 */
function startRecorderWorker(control: Worker, onFail: (reason: string) => void): Worker {
  const recorder = new Worker(new URL('../recorder/recorder.worker.ts', import.meta.url), {
    type: 'module',
    name: 'recorder',
  });
  watchRecorder(recorder, onFail);
  const link = new MessageChannel();
  const cam = new MessageChannel();
  const toControl: RecordLinkInit = { type: 'record-link', port: link.port1 };
  control.postMessage(toControl, [link.port1]);
  const init: RecorderInit = { type: 'init', link: link.port2, camera: cam.port1 };
  recorder.postMessage(init, [link.port2, cam.port1]);
  cameras().connectRecorder(cam.port2);
  return recorder;
}

export function startControlWorker(onRecorderFail: (reason: string) => void = () => {}): {
  client: ControlClient;
  worker: Worker;
  recorder: Worker | null;
  /** Cổng policy (runtime thật); bản giả không có policy.worker. */
  policy: PolicyLinks | null;
} {
  // Bản build nào chỉ có đúng một control.worker: alias trong vite.config.ts chọn file tạo worker.
  const worker = spawnControlWorker();
  // Bản giả (`fake`) có recorder giả trong cùng worker.
  const recorder = STUDIO_RUNTIME === 'real' ? startRecorderWorker(worker, onRecorderFail) : null;
  // Cổng camera và cổng policy (PLAN 3.12 mục 1): trao trước mọi lời gọi RPC nên tới control.worker trước.
  let policy: PolicyLinks | null = null;
  if (STUDIO_RUNTIME === 'real') {
    connectCamera(worker, (port) => cameras().connectPolicy(port));
    policy = policyLinks(worker, () => new PolicyWorker({ name: 'policy' }));
  }
  const client = createControlClient(worker);
  return { client, worker, recorder, policy };
}
