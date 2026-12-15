// SPDX-License-Identifier: Apache-2.0
// Tạo control.worker của runtime thật. Bản build runtime giả (`VITE_STUDIO_RUNTIME=fake`) thay file này bằng
// `fake/control-spawn.ts` qua alias trong vite.config.ts, nên mỗi bản build chỉ chứa đúng một control.worker
// (bản thường không mang runtime giả).
import {
  controlWorkerName,
  M1_LITE_ROBOT_KEY,
  M1_LITE_SIM_KEY,
  withLiteRobot,
} from './m1lite-sim.ts';

export function spawnControlWorker(): Worker {
  let flag: string | null;
  let robot: string | null;
  try {
    flag = sessionStorage.getItem(M1_LITE_SIM_KEY);
    robot = sessionStorage.getItem(M1_LITE_ROBOT_KEY);
  } catch {
    flag = null;
    robot = null;
  }
  return new Worker(new URL('./control.worker.ts', import.meta.url), {
    type: 'module',
    name: withLiteRobot(controlWorkerName(flag), robot),
  });
}
