// SPDX-License-Identifier: Apache-2.0
// Phần Camera của màn Thiết bị: thêm 1–3 camera (USB hoặc ảo), xem trước, số khung đang mở.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import { fmt } from '../i18n/ui.vi.ts';
import { M1_LITE_CAMERAS, isM1Lite } from '../runtime/m1lite.ts';
import { useStudio } from '../runtime/use-studio.ts';
import {
  CAMERA_NAMES,
  MAX_CAMERAS,
  cameras,
  type CameraEntry,
  type VideoDevice,
} from './pipeline.ts';

function useCameras() {
  const p = cameras();
  return useSyncExternalStore(p.subscribe, p.getSnapshot, p.getSnapshot);
}

function Preview({ cam }: { readonly cam: CameraEntry }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    return cameras().attachPreview(cam.name, el);
  }, [cam.name]);
  const r = cam.report;
  return (
    <figure className="card camera" data-testid={`camera-${cam.name}`}>
      <div className="camera-frame">
        <canvas
          ref={ref}
          width={640}
          height={480}
          role="img"
          aria-label={`Xem trước camera ${cam.name}`}
        />
        <span className="camera-tag mono">observation.images.{cam.name}</span>
      </div>
      <figcaption>
        <span>
          {cam.label}
          {r ? (
            <span className="muted mono" data-testid={`camera-${cam.name}-fps`}>
              {' '}
              · {r.width}×{r.height} · {fmt(r.measuredFps, 0)} fps
            </span>
          ) : null}
        </span>
        <button type="button" className="btn btn-ghost" onClick={() => cameras().remove(cam.name)}>
          Gỡ camera {cam.name}
        </button>
      </figcaption>
      {cam.error ? <ErrorBanner code={cam.error} /> : null}
    </figure>
  );
}

export function CameraSection() {
  const snap = useCameras();
  const used = new Set(snap.cameras.map((c) => c.name));
  // Có 4 tên để chọn (thêm `front` cho model train với camera trước) nhưng tối đa MAX_CAMERAS camera mở cùng lúc.
  // Faibot M1 bản gọn: 3 camera có tên cố định (forward, wrist_left, wrist_right).
  const lite = useStudio((st) => isM1Lite(st.arms.follower?.type));
  const names: readonly string[] = lite ? M1_LITE_CAMERAS : CAMERA_NAMES;
  const free = snap.cameras.length >= MAX_CAMERAS ? [] : names.filter((n) => !used.has(n));
  const [name, setName] = useState<string>(names[0]!);
  const [source, setSource] = useState('fake');
  const [devices, setDevices] = useState<VideoDevice[]>([]);
  const [busy, setBusy] = useState(false);
  const pickName = free.includes(name) ? name : (free[0] ?? '');

  const refresh = () => {
    void cameras()
      .devices()
      .then(setDevices, () => setDevices([]));
  };
  useEffect(refresh, []);

  const add = async () => {
    setBusy(true);
    try {
      if (source === 'fake') await cameras().add(pickName, 'fake');
      else {
        const dev = devices.find((d) => d.deviceId === source);
        await cameras().add(pickName, 'usb', source === 'usb' ? '' : source, dev?.label ?? '');
        refresh();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="cam-title" className="section">
      <div className="section-head">
        <h2 id="cam-title">Camera</h2>
        <p className="muted">
          Tối đa {MAX_CAMERAS} camera, ghi vào <code>observation.images.&lt;tên&gt;</code>.{' '}
          <span
            data-testid="camera-open-frames"
            data-open={snap.openFrames}
            data-max={snap.maxOpenFrames}
          >
            Khung đang mở: {snap.openFrames}
          </span>
        </p>
      </div>
      {snap.error ? (
        <ErrorBanner code={snap.error} onDismiss={() => cameras().dismissError()} />
      ) : null}
      {free.length > 0 ? (
        <div className="toolbar">
          <label className="field">
            <span>Tên</span>
            <select value={pickName} onChange={(e) => setName(e.target.value)}>
              {free.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Nguồn camera</span>
            <select value={source} onChange={(e) => setSource(e.target.value)}>
              <option value="fake">Camera ảo</option>
              <option value="usb">Camera USB mặc định</option>
              {devices
                .filter((d) => d.deviceId)
                .map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label}
                  </option>
                ))}
            </select>
          </label>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => void add()}
          >
            {busy ? 'Đang mở camera…' : 'Thêm camera'}
          </button>
        </div>
      ) : null}
      {snap.cameras.length > 0 ? (
        <div className="camera-grid">
          {snap.cameras.map((c) => (
            <Preview key={c.name} cam={c} />
          ))}
        </div>
      ) : null}
    </section>
  );
}
