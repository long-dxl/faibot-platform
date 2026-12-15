// SPDX-License-Identifier: Apache-2.0
// Dedicated worker giữ vòng điều khiển (WP-U02a): phục vụ runtime thật của `@faibotic/runtime/worker`
// (HAL SO-101, StsBus, WebSerial hoặc robot ảo trên VirtualStsBus). File này không được dẫn tới
// `fake-runtime.ts` (luật import của infra, PLAN 3.5 điểm 4); bản giả nằm ở `fake/control.worker.ts`, chỉ
// dựng khi build với `VITE_STUDIO_RUNTIME=fake`.
// Điểm vào `worker` của runtime (PLAN 3.5 điểm 4): chỉ file này của Platform được nhập (luật ALLOW, PLAN 3.12 mục 4).
import { PolicyLinkRuntime } from '@faibotic/policy/link';
import {
  cameraPortSource,
  createControlRuntime,
  type CameraPortSource,
  type ControlRuntimeApi,
} from '@faibotic/runtime/worker';
import type {
  RecordLinkFromRecorder,
  RecordLinkPort,
  RecordLinkToRecorder,
} from '@faibotic/contracts';
import type { RecordLinkInit } from '../recorder/protocol.ts';
import type { Endpoint } from './endpoint.ts';
import { serveControl } from './control-host.ts';
import { POLICY_OPEN_TIMEOUT_MS } from './control-timeouts.ts';
import { m1LitePhysicalOf, m1LiteTestConfigOf } from './m1lite-sim.ts';
import type { CameraPortInit, PolicyPortInit } from './policy-links.ts';

/**
 * Đầu runtime của cổng ghi C5 (PLAN 3.7 mục 1). Main trao `MessagePort` nối thẳng recorder.worker ngay sau khi
 * tạo worker (thông điệp `record-link`); thông điệp runtime gửi trước lúc đó được giữ lại rồi gửi theo thứ tự.
 */
class RecordLink implements RecordLinkPort<RecordLinkToRecorder, RecordLinkFromRecorder> {
  onmessage: ((ev: { readonly data: RecordLinkFromRecorder }) => void) | null = null;
  private port: MessagePort | null = null;
  private queue: [RecordLinkToRecorder, Transferable[]][] = [];

  postMessage(message: RecordLinkToRecorder, transfer: Transferable[] = []): void {
    if (this.port === null) this.queue.push([message, transfer]);
    else this.port.postMessage(message, transfer);
  }

  attach(port: MessagePort): void {
    this.port = port;
    port.onmessage = (ev: MessageEvent<RecordLinkFromRecorder>) =>
      this.onmessage?.({ data: ev.data });
    for (const [m, t] of this.queue) port.postMessage(m, t);
    this.queue = [];
  }
}

/**
 * Cổng policy và cổng camera (PLAN 3.12 mục 1, README runtime mục C5 rollout). Main trao cổng policy trước lần
 * nạp đầu và sau mỗi `unloadPolicy` (một cổng chỉ nạp một model), cổng camera một lần lúc khởi động. Cổng mới
 * thay cổng cũ: cổng cũ bị đóng. Cổng tới trước khi runtime dựng xong thì giữ lại rồi gắn sau.
 */
class RolloutPorts {
  private runtime: ControlRuntimeApi | null = null;
  private policyPort: MessagePort | null = null;
  private cameraPort: MessagePort | null = null;
  private camera: CameraPortSource | null = null;

  bind(runtime: ControlRuntimeApi): void {
    this.runtime = runtime;
    if (this.policyPort !== null) this.attachPolicy(this.policyPort);
    if (this.camera !== null) runtime.attachCamera(this.camera.images);
  }

  policy(port: MessagePort): void {
    if (this.policyPort !== port) this.policyPort?.close();
    this.policyPort = port;
    if (this.runtime !== null) this.attachPolicy(port);
  }

  cameraLink(port: MessagePort): void {
    this.camera?.close();
    this.cameraPort?.close();
    this.cameraPort = port;
    this.camera = cameraPortSource(port);
    this.runtime?.attachCamera(this.camera.images);
  }

  private attachPolicy(port: MessagePort): void {
    this.runtime?.attachPolicy((req, onPhase) => {
      const p = new PolicyLinkRuntime(port, {
        repo: req.repo,
        revision: req.revision,
        onPhase,
        openTimeoutMs: POLICY_OPEN_TIMEOUT_MS,
      });
      return { policy: p, selfTest: () => p.selfTest(), release: () => p.detach() };
    });
  }
}

const link = new RecordLink();
const ports = new RolloutPorts();
type PortMessage = RecordLinkInit | PolicyPortInit | CameraPortInit;
self.addEventListener('message', (ev: MessageEvent<PortMessage | object>) => {
  const d = ev.data;
  if (!('type' in d)) return;
  if (d.type === 'record-link') link.attach(d.port);
  else if (d.type === 'policy-port') ports.policy(d.port);
  else if (d.type === 'camera-port') ports.cameraLink(d.port);
});

/** Hàm phát sự kiện runtime nhận: tập sự kiện của Platform rộng hơn (thêm phần rollout), nên phát được mọi sự kiện runtime. */
type RuntimeEmitOfWorker = Parameters<typeof createControlRuntime>[0]['emit'];
type RolloutEmitOfWorker = NonNullable<Parameters<typeof createControlRuntime>[0]['emitRollout']>;

serveControl(self as unknown as Endpoint, ({ emit }) => {
  const runtime = createControlRuntime({
    emit: emit as RuntimeEmitOfWorker,
    emitRollout: emit as RolloutEmitOfWorker,
    // Bản gọn: trạng thái đế và lift (`runtime.motion`), số đọc leader thứ hai.
    emitMotion: emit,
    emitSecondLeader: emit,
    m1LiteTestConfig: m1LiteTestConfigOf((self as { name?: string }).name),
    ...(m1LitePhysicalOf((self as { name?: string }).name)
      ? { m1LitePhysical: m1LitePhysicalOf((self as { name?: string }).name)! }
      : {}),
    recordLink: link,
  });
  ports.bind(runtime);
  return runtime;
});

/** Kiểu lệnh giả lập của runtime cho phần còn lại của Studio (chỉ kiểu, không kéo mã runtime vào main). */
export type { DeviceSimFault, SimControlApi, SimFault, SimMotion } from '@faibotic/runtime/worker';
