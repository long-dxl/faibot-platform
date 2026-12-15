// SPDX-License-Identifier: Apache-2.0
// Một kho `Platform` cho cả app và hook đọc bản chụp.
import { useSyncExternalStore } from 'react';
import { startControlWorker } from './control-client.ts';
import { Studio, type StudioSnapshot } from './studio.ts';
import { lazyStudio } from './studio-boot.ts';

export { restartStudio } from './studio-boot.ts';

/** Kho của app; tạo và khởi động worker ở lần gọi đầu. */
export const studio: () => Studio = lazyStudio(() => {
  const s = new Studio(() => {
    const { client, worker, recorder, policy } = startControlWorker((r) => s.recorderFailed(r));
    worker.addEventListener('error', () => s.workerCrashed());
    return {
      client,
      policy,
      dispose: () => {
        client.dispose();
        worker.terminate();
        recorder?.terminate();
        policy?.dispose();
      },
    };
  });
  return s;
});

/**
 * Đọc một phần bản chụp. `select` phải trả tham chiếu ổn định (một trường của bản chụp), để component
 * chỉ render lại khi phần đó đổi: khớp gửi 30 Hz không làm cả khung render lại.
 */
export function useStudio<T>(select: (s: StudioSnapshot) => T): T {
  const s = studio();
  const get = () => select(s.getSnapshot());
  return useSyncExternalStore(s.subscribe, get, get);
}
