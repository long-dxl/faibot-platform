// SPDX-License-Identifier: Apache-2.0
// Khe twin 3D của Faibot M1. Cảnh M1 (`twin/m1/m1-scene.ts`, chunk lười `m1-scene`) do lane m1-ui-twin cung cấp theo
// chữ ký chốt ở PLAN 3.15 mục E (`mountM1Twin(stage, { onLost })` → `{ setPose, dispose }`). Nạp qua
// `import.meta.glob`: chưa có file cảnh thì bảng rỗng, khe hiện chỗ giữ rõ ràng thay vì lỗi build; có file thì tự gắn.
// Đổi đơn vị runtime → cảnh: khớp quay độ → rad, kẹp giữ 0–100, lift 0–100 → 0–0,5 m.
import { useEffect, useRef, useState } from 'react';
import { useStudio } from '../runtime/use-studio.ts';
import { pushPose } from './pose-rate.ts';

/** Điều khiển cảnh M1 (chữ ký PLAN 3.15 mục E). */
export interface M1TwinHandle {
  setPose(q: Readonly<Record<string, number>>): void;
  dispose(): void;
}

interface M1SceneModule {
  mountM1Twin(stage: HTMLElement, opts?: { readonly onLost?: () => void }): Promise<M1TwinHandle>;
}

// Platform bản dùng thử không đóng gói Faibot M1 bản đầy đủ (cảnh và `m1.glb` chờ bản 6+1): Vite thay biến build lúc
// build nên nhánh glob bị bỏ, không sinh chunk `m1-scene` hay file `m1-*.glb` (platform-app-pack kiểm lại).
const SCENES: Record<string, () => Promise<M1SceneModule>> =
  import.meta.env.VITE_PLATFORM_APP === '1'
    ? {}
    : import.meta.glob<M1SceneModule>('./m1/m1-scene.ts');

/** Hàm nạp cảnh M1; `null` khi bản build chưa có cảnh. */
export function m1SceneLoader(): (() => Promise<M1SceneModule>) | null {
  return Object.values(SCENES)[0] ?? null;
}

/** Hành trình lift theo joints.json (m). */
const LIFT_M = 0.5;

/** Giá trị khớp từ runtime (`<khớp>.pos`, đơn vị thiết bị) sang tư thế của cảnh M1. */
export function m1ScenePose(values: Readonly<Record<string, number>>): Record<string, number> {
  const q: Record<string, number> = {};
  for (const [k, v] of Object.entries(values)) {
    if (!k.endsWith('.pos')) continue;
    const j = k.slice(0, -4);
    if (j === 'lift') q[j] = (v / 100) * LIFT_M;
    else if (j.endsWith('_gripper')) q[j] = v;
    else q[j] = (v * Math.PI) / 180;
  }
  return q;
}

/** Chuỗi ngắn đại diện một tư thế: góc khớp làm tròn 0,01 rad (kẹp 1 %, lift 1 mm), theo thứ tự tên. */
export function poseSignature(q: Readonly<Record<string, number>>): string {
  return Object.keys(q)
    .sort()
    .map((k) => {
      const v = q[k]!;
      return (
        k === 'lift'
          ? Math.round(v * 1000)
          : k.endsWith('_gripper')
            ? Math.round(v)
            : Math.round(v * 100)
      ).toString();
    })
    .join(',');
}

type Status = 'loading' | 'ready' | 'failed' | 'absent';

/** `maxHz`: nhịp tối đa đẩy tư thế (vẽ lại) vào cảnh; không có thì theo mỗi tick runtime. */
export function M1TwinView({ maxHz }: { readonly maxHz?: number } = {}) {
  const stage = useRef<HTMLDivElement>(null);
  const handle = useRef<M1TwinHandle | null>(null);
  const lastPose = useRef(0);
  const load = m1SceneLoader();
  const [status, setStatus] = useState<Status>(load ? 'loading' : 'absent');
  const joints = useStudio((s) => s.joints.follower);

  useEffect(() => {
    const el = stage.current;
    if (el === null || load === null) return;
    let alive = true;
    load()
      .then((m) => m.mountM1Twin(el, { onLost: () => setStatus('failed') }))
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
  }, [load]);

  useEffect(() => {
    const h = handle.current;
    if (!joints || !h) return;
    return pushPose(lastPose, maxHz, () => {
      const q = m1ScenePose(joints.values);
      h.setPose(q);
      // Dấu tư thế vừa đặt (để kiểm thử thấy twin đổi theo runtime); ghi thẳng lên DOM, không vẽ lại React.
      if (stage.current) stage.current.dataset['pose'] = poseSignature(q);
    });
  }, [joints, status, maxHz]);

  return (
    <figure className="twin card" aria-labelledby="m1-twin-cap">
      <div ref={stage} className="twin-stage" data-testid="twin-stage" data-status={status}>
        {status === 'loading' ? (
          <p className="twin-msg">Đang nạp mô hình 3D của Faibot M1…</p>
        ) : null}
        {status === 'absent' ? (
          <p className="twin-msg" data-testid="m1-twin-placeholder">
            Bản Platform này chưa có twin 3D của Faibot M1. Vị trí 15 khớp vẫn cập nhật ở bảng bên
            cạnh.
          </p>
        ) : null}
        {status === 'failed' ? (
          <p className="twin-msg">
            Trình duyệt không vẽ được 3D (WebGL bị tắt). Số liệu khớp vẫn cập nhật ở bảng bên cạnh.
          </p>
        ) : null}
      </div>
      <figcaption id="m1-twin-cap" className="muted">
        Twin 3D của Faibot M1 theo tư thế runtime gửi về. Lift hiện theo số đọc, chưa hiệu chuẩn.
      </figcaption>
    </figure>
  );
}
