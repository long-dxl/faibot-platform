// SPDX-License-Identifier: Apache-2.0
// Khung twin 3D: nạp `twin-scene.ts` (và `three`) lười, đẩy tư thế follower nhận từ runtime vào cảnh.
// Không có WebGL thì hiện dòng báo, các số khớp vẫn ở bảng bên cạnh.
import { jointFromLeRobot } from '@faibotic/kinematics';
import { useEffect, useRef, useState } from 'react';
import { MOTORS } from '../runtime/motors.ts';
import { useStudio } from '../runtime/use-studio.ts';
import { pushPose } from './pose-rate.ts';
import type { TwinHandle } from './twin-scene.ts';

type Status = 'loading' | 'ready' | 'failed';

/** `maxHz`: nhịp tối đa đẩy tư thế (vẽ lại) vào cảnh; không có thì theo mỗi tick runtime. */
export function TwinView({ maxHz }: { readonly maxHz?: number } = {}) {
  const stage = useRef<HTMLDivElement>(null);
  const handle = useRef<TwinHandle | null>(null);
  const lastPose = useRef(0);
  const [status, setStatus] = useState<Status>('loading');
  const joints = useStudio((s) => s.joints.follower);

  useEffect(() => {
    const el = stage.current;
    if (el === null) return;
    let alive = true;
    import('./twin-scene.ts')
      .then((m) => m.mountTwin(el, { onLost: () => setStatus('failed') }))
      .then(
        (h) => {
          if (!alive) {
            h.dispose();
            return;
          }
          handle.current = h;
          setStatus('ready');
        },
        () => alive && setStatus('failed'),
      );
    return () => {
      alive = false;
      handle.current?.dispose();
      handle.current = null;
    };
  }, []);

  useEffect(() => {
    const h = handle.current;
    if (!joints || !h) return;
    return pushPose(lastPose, maxHz, () =>
      h.setPose(MOTORS.map((m, i) => jointFromLeRobot(i, joints.values[`${m}.pos`] ?? 0))),
    );
  }, [joints, status, maxHz]);

  return (
    <figure className="twin card" aria-labelledby="twin-cap">
      <div ref={stage} className="twin-stage" data-testid="twin-stage" data-status={status}>
        {status === 'loading' ? <p className="twin-msg">Đang nạp mô hình 3D…</p> : null}
        {status === 'failed' ? (
          <p className="twin-msg">
            Trình duyệt không vẽ được 3D (WebGL bị tắt). Số liệu khớp vẫn cập nhật ở bảng bên dưới.
          </p>
        ) : null}
      </div>
      <figcaption id="twin-cap" className="muted">
        Twin 3D của tay follower theo tư thế runtime gửi về. Kéo để xoay góc nhìn.
      </figcaption>
    </figure>
  );
}
