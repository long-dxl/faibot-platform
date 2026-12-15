// SPDX-License-Identifier: Apache-2.0
// Trang thử codec/mux (WP-301): chạy lần lượt từng cấu hình trong ma trận, mỗi cấu hình 2 camera
// song song (mỗi camera một worker), gửi số đo và mp4 về máy chủ preview (/__spike/save) để
// tools/compat/faibotic_compat/video_gate.py kiểm bằng PyAV và torchcodec.
import { ALL_CASES } from './cases.ts';
import type { EncodeReply, EncodeRequest } from './protocol.ts';

const params = new URLSearchParams(location.search);
const SECONDS = Number(params.get('seconds') ?? '10');
const FPS = 30;
const W = 640;
const H = 480;
const CAMERAS = 2;
const GOP = 2;

/** `?cases=h264-sw,av1-sw` để chạy một phần ma trận. */
const CASES = ALL_CASES.filter((c) => params.get('cases')?.split(',').includes(c.id) ?? true);

const log = (s: string): void => {
  const el = document.getElementById('log');
  if (el !== null) el.textContent += `${s}\n`;
};

async function save(name: string, body: BodyInit): Promise<void> {
  await fetch(`/__spike/save?name=${encodeURIComponent(name)}`, { method: 'POST', body }).catch(
    () => undefined,
  );
}

function encodeOne(req: EncodeRequest): Promise<EncodeReply> {
  return new Promise((resolve) => {
    const w = new Worker(new URL('./encode.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e: MessageEvent<EncodeReply>) => {
      w.terminate();
      resolve(e.data);
    };
    w.onerror = (e) => {
      w.terminate();
      resolve({
        id: req.case.id,
        camera: req.camera,
        supported: true,
        error: `worker lỗi: ${e.message}`,
        frames: 0,
        keyframes: 0,
        latencyP50: 0,
        latencyP95: 0,
        latencyMax: 0,
        maxQueue: 0,
        lateFrames: 0,
        wallMs: 0,
        bytes: 0,
      });
    };
    w.postMessage(req);
  });
}

async function main(): Promise<void> {
  const results: Omit<EncodeReply, 'mp4'>[] = [];
  for (const c of CASES) {
    const replies = await Promise.all(
      Array.from({ length: CAMERAS }, (_, camera) =>
        encodeOne({
          case: c,
          camera,
          width: W,
          height: H,
          fps: FPS,
          frames: SECONDS * FPS,
          gop: GOP,
        }),
      ),
    );
    for (const r of replies) {
      const { mp4, ...rest } = r;
      results.push(rest);
      if (mp4 !== undefined) await save(`${r.id}-cam${r.camera}.mp4`, mp4);
      log(JSON.stringify(rest));
    }
  }
  const env = {
    userAgent: navigator.userAgent,
    gpu: 'gpu' in navigator,
    seconds: SECONDS,
    fps: FPS,
    width: W,
    height: H,
    cameras: CAMERAS,
    gop: GOP,
  };
  await save('result.json', JSON.stringify({ env, cases: CASES, results }, null, 2));
  const status = document.getElementById('status');
  if (status !== null) status.textContent = 'Xong';
}

void main();
