// SPDX-License-Identifier: Apache-2.0
// Màn Ghi dữ liệu (WP-308b): mở dataset, ghi từng episode trong lúc teleop, dừng và lưu, bỏ episode, chốt
// dataset. Mọi thao tác đi qua C5 record (`openDataset`, `startRecord`…); trạng thái lấy từ `runtime.record`.
// UI không tự đặt tên đặc trưng: runtime dựng `DatasetMeta` từ tay follower và danh sách camera.
import type { CameraConfig } from '@faibotic/contracts';
import { useEffect, useId, useRef, useState, useSyncExternalStore, type Ref } from 'react';
import { Link } from '../app/router.tsx';
import type { Screen } from '../app/routes.ts';
import { cameras as cameraPipeline } from '../camera/pipeline.ts';
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import { FeatureLocked } from '../components/FeatureLocked.tsx';
import { NeedArm } from '../components/NeedArm.tsx';
import { lockedFeature, robotLabel } from '../runtime/robots.ts';
import { PageHead } from '../components/PageHead.tsx';
import { errorTextOf } from '../i18n/errors.vi.ts';
import { ENTRY_RELEASE_NOTE, fmt } from '../i18n/ui.vi.ts';
import { M1ModePicker } from '../components/M1ModePicker.tsx';
import { M1LiteModePicker, M1LitePanel, modeBlocked } from '../components/M1LitePanel.tsx';
import {
  M1_LITE_CAMERAS,
  M1_LITE_MODE_LABEL,
  isM1Lite,
  liteRecordNote,
  liteMissingCameras,
  m1LiteMap,
  recordBlockedByLift,
} from '../runtime/m1lite.ts';
import { useM1LiteChoice } from '../runtime/m1lite-mode.ts';
import { M1_MAPS, M1_MODE_LABEL, SO101_MAP, TELEOP_FPS } from '../runtime/joint-map.ts';
import { useM1TeleopMode } from '../runtime/teleop-mode.ts';
import {
  SAVED_LABEL,
  SAVED_WORD,
  STORE_NOTE,
  throttleWaitMs,
  type RecordPhase,
  type RecordStatus,
} from '../runtime/record.ts';
import type { TakeLog } from '../runtime/record-log.ts';
import { studio, useStudio } from '../runtime/use-studio.ts';
import { formatBytes, PersistWarning, StorageWarning } from './storage.tsx';
import type { RecoveryPreview } from '../dataset/disk.ts';
import { recoveryText } from '../dataset/recovery-text.ts';

/** Nhãn pha ghi. */
export const PHASE_LABEL: Readonly<Record<RecordPhase, string>> = {
  closed: 'Chưa mở dataset',
  ready: 'Sẵn sàng ghi',
  recording: 'Đang ghi',
  saving: 'Đang lưu',
};

const PHASE_TONE: Readonly<Record<RecordPhase, string>> = {
  closed: 'off',
  ready: 'idle',
  recording: 'bad',
  saving: 'warn',
};

function seconds(frames: number, fps: number): string {
  return `${fmt(frames / fps)} s`;
}

/** Một camera đang chạy; `ready` khi camera.worker đã báo kích thước khung thật. */
interface StreamingCamera extends CameraConfig {
  readonly ready: boolean;
}

/**
 * Camera đang chạy ở màn Thiết bị, dùng được để ghi. Kích thước khung lấy từ báo cáo của camera.worker (khung
 * thật), không đoán: meta khai sai kích thước thì writer từ chối mọi khung (`dataset.frame_invalid`) và episode
 * bị bỏ ngay. Camera chưa báo thì `ready = false` và màn khoá nút Mở dataset kèm lý do.
 */
function useStreamingCameras(): readonly StreamingCamera[] {
  const p = cameraPipeline();
  const snap = useSyncExternalStore(p.subscribe, p.getSnapshot, p.getSnapshot);
  return snap.cameras
    .filter((c) => c.error === null)
    .map((c) => {
      const w = c.report?.width ?? 0;
      const h = c.report?.height ?? 0;
      return { name: c.name, width: w, height: h, fps: TELEOP_FPS, ready: w > 0 && h > 0 };
    });
}

function PhaseBadge({ status }: { readonly status: RecordStatus | null }) {
  const phase = status?.phase ?? 'closed';
  const ep = status?.episodeIndex;
  const label =
    (phase === 'recording' || phase === 'saving') && ep !== null && ep !== undefined
      ? `${PHASE_LABEL[phase]} episode ${ep}`
      : PHASE_LABEL[phase];
  return (
    <p className="chip record-phase" role="status" data-testid="record-phase" data-phase={phase}>
      <span className={`dot dot-${PHASE_TONE[phase]}`} aria-hidden="true" />
      {label}
    </p>
  );
}

function OpenForm() {
  const cams = useStreamingCameras();
  const [repoId, setRepoId] = useState('');
  const [picked, setPicked] = useState<Readonly<Record<string, boolean>>>({});
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const id = useId();
  const valid = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/.test(repoId.trim());
  const showError = touched && !valid;

  const chosen = cams.filter((c) => picked[c.name] !== false);
  const liteFollower = useStudio((st) => isM1Lite(st.arms.follower?.type));
  const missingLite = liteFollower
    ? M1_LITE_CAMERAS.filter((n) => !chosen.some((c) => c.name === n))
    : [];
  const waiting = chosen.filter((c) => !c.ready);
  const name = repoId.trim();
  // Dataset cùng tên đã có trên máy (phiên trước hoặc đã chốt): mở là ghi tiếp (`resume`).
  const existing = useStudio((s) => s.disk?.find((d) => d.repoId === name) ?? null);
  const [preview, setPreview] = useState<RecoveryPreview | null>(null);
  const needsRecovery = existing?.needsRecovery === true;
  useEffect(() => {
    setPreview(null);
    if (!needsRecovery) return;
    let live = true;
    void studio()
      .previewRecovery(name)
      .then((p) => {
        if (live) setPreview(p);
      });
    return () => {
      live = false;
    };
  }, [name, needsRecovery]);

  const submit = async () => {
    setTouched(true);
    if (!valid || waiting.length > 0) return;
    setBusy(true);
    await studio().openDataset(
      name,
      TELEOP_FPS,
      chosen.map(({ ready: _r, ...c }) => c),
      existing !== null,
    );
    setBusy(false);
  };

  return (
    <form
      className="card record-card"
      aria-labelledby={`${id}-h`}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      noValidate
    >
      <h2 id={`${id}-h`}>Mở dataset</h2>
      <div className="form-row">
        <label htmlFor={`${id}-repo`}>Tên dataset trên Hugging Face</label>
        <input
          id={`${id}-repo`}
          className="input mono"
          value={repoId}
          onChange={(e) => setRepoId(e.target.value)}
          onBlur={() => setTouched(true)}
          placeholder="lab-robot/gap-khoi"
          autoComplete="off"
          spellCheck={false}
          aria-invalid={showError || undefined}
          aria-describedby={`${id}-repo-help${showError ? ` ${id}-repo-err` : ''}`}
          required
        />
        <p id={`${id}-repo-help`} className="hint">
          Dạng tổ-chức/tên-dataset, chữ không dấu. {STORE_NOTE}
        </p>
        {showError ? (
          <p id={`${id}-repo-err`} className="hint hint-error">
            Tên cần có một dấu “/”, ví dụ lab-robot/gap-khoi.
          </p>
        ) : null}
      </div>
      {existing ? (
        <p className="note" role="status" data-testid="record-existing">
          Dataset <span className="mono">{existing.repoId}</span> đã có trên máy:{' '}
          {existing.totalEpisodes} episode, {existing.totalFrames} khung. Ghi tiếp sẽ nối episode
          mới sau các episode đã lưu; chọn đúng các camera như lần ghi trước.
          {needsRecovery
            ? ` Lần ghi trước dừng giữa chừng; khi mở, Platform dọn phần ghi dở. ${
                preview ? recoveryText(preview) : ''
              }`
            : ''}
        </p>
      ) : null}
      <dl className="facts">
        <div>
          <dt>Tần số ghi</dt>
          <dd>{TELEOP_FPS} fps, bằng tần số teleop</dd>
        </div>
        <div>
          <dt>Định dạng</dt>
          <dd>LeRobotDataset v3.0</dd>
        </div>
      </dl>
      <fieldset className="form-row">
        <legend>Camera ghi vào dataset</legend>
        {cams.length === 0 ? (
          <p className="hint">
            Chưa có camera nào đang chạy. Dataset vẫn ghi được chỉ với vị trí khớp; thêm camera ở{' '}
            <Link to="/thiet-bi">màn Thiết bị</Link>.
          </p>
        ) : (
          <ul className="check-list">
            {cams.map((c) => (
              <li key={c.name}>
                <label>
                  <input
                    type="checkbox"
                    checked={picked[c.name] !== false}
                    onChange={(e) => setPicked({ ...picked, [c.name]: e.target.checked })}
                  />
                  <span className="mono">observation.images.{c.name}</span>{' '}
                  <span className="muted" data-testid={`record-camera-size-${c.name}`}>
                    {c.ready ? `${c.width}×${c.height}` : 'đang chờ khung đầu tiên…'}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        )}
        {missingLite.length > 0 ? (
          <p className="hint hint-warn" data-testid="record-m1lite-cameras">
            Faibot M1 bản gọn ghi 3 camera {M1_LITE_CAMERAS.join(', ')}. Chưa có:{' '}
            {missingLite.join(', ')}. Thêm ở <Link to="/thiet-bi">màn Thiết bị</Link>; vẫn mở
            dataset được với camera đang có.
          </p>
        ) : null}
      </fieldset>
      <div className="row-actions">
        <button
          type="submit"
          className="btn btn-primary"
          disabled={busy || waiting.length > 0}
          aria-describedby={waiting.length > 0 ? `${id}-cam-wait` : undefined}
        >
          {existing ? 'Ghi tiếp dataset này' : 'Mở dataset'}
        </button>
        {waiting.length > 0 ? (
          <span
            id={`${id}-cam-wait`}
            className="hint"
            role="status"
            data-testid="record-camera-wait"
          >
            Chờ camera {waiting.map((c) => c.name).join(', ')} gửi khung đầu tiên để biết kích thước
            ảnh ghi vào dataset.
          </span>
        ) : null}
      </div>
    </form>
  );
}

function Metrics({ status, fps }: { readonly status: RecordStatus; readonly fps: number }) {
  const free =
    status.storage === null
      ? null
      : Math.max(0, status.storage.quotaBytes - status.storage.usageBytes);
  return (
    <dl className="facts record-metrics" data-testid="record-metrics">
      <div>
        <dt>Số khung</dt>
        <dd className="num" data-testid="record-frames">
          {status.frames}
        </dd>
      </div>
      <div>
        <dt>Thời lượng</dt>
        <dd>{seconds(status.frames, fps)}</dd>
      </div>
      <div>
        <dt>Hàng đợi mã hoá</dt>
        <dd>{status.encodeQueue} khung</dd>
      </div>
      <div>
        <dt>Độ lệch ảnh p95</dt>
        <dd>{status.imageLagP95Ms === null ? '–' : `${fmt(status.imageLagP95Ms)} ms`}</dd>
      </div>
      <div>
        <dt>Khung dùng lại</dt>
        <dd>
          {status.heldFrames} khớp · {status.reusedImages} ảnh
        </dd>
      </div>
      <div>
        <dt>Dung lượng còn</dt>
        <dd data-testid="record-free">{free === null ? '–' : formatBytes(free)}</dd>
      </div>
    </dl>
  );
}

/** Xác nhận trước khi bỏ episode đang ghi: dữ liệu episode này mất hẳn. */
function DiscardConfirm({
  index,
  onConfirm,
  onCancel,
}: {
  readonly index: number;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const id = useId();
  useEffect(() => ref.current?.focus(), []);
  return (
    <div
      className="prompt prompt-danger"
      role="alertdialog"
      aria-labelledby={`${id}-t`}
      aria-describedby={`${id}-d`}
      data-testid="discard-confirm"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.shiftKey) {
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <h3 id={`${id}-t`}>Bỏ episode {index}?</h3>
      <p id={`${id}-d`}>
        Phần đã ghi của episode này bị bỏ và không lấy lại được. Các episode {SAVED_WORD} không bị
        ảnh hưởng; teleop vẫn chạy.
      </p>
      <div className="row-actions">
        <button ref={ref} type="button" className="btn btn-danger" onClick={onConfirm}>
          Bỏ episode {index}
        </button>
        <button type="button" className="btn btn-secondary" onClick={onCancel}>
          Ghi tiếp
        </button>
      </div>
    </div>
  );
}

const nowMs = (): number => performance.timeOrigin + performance.now();

/**
 * Runtime vừa báo giảm nhịp: còn phải chờ bao lâu (ms) mới cho ghi. Ghi lúc nhịp chưa ổn định thì runtime bỏ
 * episode ngay (không ghi dữ liệu lệch), nên khoá nút và nói lý do thay vì để lệnh ghi mất đi không rõ vì sao.
 */
function useThrottleWait(): number {
  const at = useStudio((s) => s.throttledAt);
  const [now, setNow] = useState(nowMs);
  useEffect(() => {
    if (at === null) return;
    const t = setTimeout(() => setNow(nowMs()), throttleWaitMs(at, nowMs()) + 20);
    return () => clearTimeout(t);
  }, [at]);
  return throttleWaitMs(at, now);
}

/** Câu giải thích dataset Faibot M1 ở màn Ghi: luôn đủ 13 khớp, khớp không được lái ghi gì. */
export const M1_RECORD_NOTE =
  'Dataset Faibot M1 luôn ghi đủ 15 khớp. Khớp leader không lái được ghi bằng vị trí tay đang giữ, lift khoá ghi vị trí đọc được. Đổi kiểu lái thì dừng teleop trước.';

function EpisodePanel({ status }: { readonly status: RecordStatus }) {
  const session = useStudio((s) => s.session);
  const dataset = useStudio((s) => s.recordLog.datasets.find((d) => d.repoId === status.repoId));
  const fps = dataset?.fps ?? TELEOP_FPS;
  const [task, setTask] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [taskTouched, setTaskTouched] = useState(false);
  const id = useId();
  const recording = status.phase === 'recording';
  const saving = status.phase === 'saving';
  const teleop = session === 'teleop' || session === 'record';
  const taskOk = task.trim().length > 0;
  const unstable = useThrottleWait() > 0;
  const s = studio();
  // Faibot M1: leader lái tay theo kiểu đã chọn (chung với màn Teleop); dataset vẫn đủ 15 khớp.
  const m1 = useStudio((st) => st.arms.follower?.type === 'faibot_m1');
  const mode = useM1TeleopMode();
  const desc = useStudio((st) => st.devices.follower);
  const leaderOk = useStudio((st) => st.arms.leader?.calibrated === true);
  const liftState = useStudio((st) => st.motion?.lift);
  const lite = isM1Lite(desc?.type) ? desc : undefined;
  const liteChoice = useM1LiteChoice();
  const secondOk = useStudio((st) => st.secondLeader !== null);
  const liteBlocked = lite ? modeBlocked(liteChoice.mode, leaderOk, secondOk) : null;
  // Bản gọn: lift chưa về gốc thì không ghi (runtime cũng chặn, `hal.lift_not_homed`).
  const liftBlock = lite ? recordBlockedByLift(liftState) : null;
  const map = lite ? m1LiteMap(lite, liteChoice.mode) : m1 ? M1_MAPS[mode] : SO101_MAP;

  useEffect(() => {
    if (!recording) setConfirm(false);
  }, [recording]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  const start = () => {
    setTaskTouched(true);
    if (!taskOk) return;
    void run(() => s.startRecord(task.trim()));
  };

  return (
    <section className="card record-card" aria-labelledby={`${id}-h`}>
      <div className="device-head">
        <h2 id={`${id}-h`}>Episode</h2>
        <p className="muted record-count" data-testid="record-saved">
          {SAVED_LABEL}: {status.episodes} episode · {status.totalFrames} khung
        </p>
      </div>
      <div className="form-row">
        <label htmlFor={`${id}-task`}>Việc trong episode (task)</label>
        <input
          id={`${id}-task`}
          className="input"
          value={task}
          onChange={(e) => setTask(e.target.value)}
          placeholder="Gắp khối đỏ bỏ vào hộp"
          disabled={recording || saving}
          aria-invalid={(taskTouched && !taskOk) || undefined}
          aria-describedby={`${id}-task-help`}
        />
        <p id={`${id}-task-help`} className={taskTouched && !taskOk ? 'hint hint-error' : 'hint'}>
          {taskTouched && !taskOk
            ? 'Nhập một câu mô tả việc trước khi ghi.'
            : 'Câu này ghi vào cột task của dataset, dùng khi train policy.'}
        </p>
      </div>
      {m1 ? <M1ModePicker disabled={teleop || recording || busy} /> : null}
      {lite ? (
        <M1LiteModePicker
          disabled={teleop || recording || busy}
          leader={leaderOk}
          second={secondOk}
        />
      ) : null}
      {lite ? (
        <p className="hint" data-testid="record-m1lite-note">
          {liteRecordNote(lite.type)}
          {teleop ? ` Đang lái: ${M1_LITE_MODE_LABEL[liteChoice.mode].toLowerCase()}.` : ''}
        </p>
      ) : null}
      {m1 ? (
        <p className="hint" data-testid="record-m1-note">
          {M1_RECORD_NOTE}
          {teleop ? ` Đang lái: ${M1_MODE_LABEL[mode].toLowerCase()}.` : ''}
        </p>
      ) : null}
      {!teleop && !recording ? (
        <div className="note record-need-teleop">
          <p>
            {m1
              ? 'Chỉ ghi được khi đang teleop. Chọn tay leader sẽ lái, đặt leader ở tư thế giống tay đó rồi bắt đầu.'
              : 'Chỉ ghi được khi đang teleop. Đặt hai tay ở tư thế giống nhau rồi bắt đầu.'}{' '}
            {ENTRY_RELEASE_NOTE}
          </p>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busy || session !== 'idle' || liteBlocked !== null}
            onClick={() =>
              void run(async () => {
                s.clearTicks();
                await s.call('startTeleop', { map, fps: TELEOP_FPS });
                s.patchArm('follower', { torque: true });
              })
            }
          >
            Bắt đầu teleop
          </button>
        </div>
      ) : null}
      <Metrics status={status} fps={fps} />
      {confirm && recording ? (
        <DiscardConfirm
          index={status.episodeIndex ?? 0}
          onConfirm={() => {
            setConfirm(false);
            void run(() => s.discardEpisode());
          }}
          onCancel={() => setConfirm(false)}
        />
      ) : (
        <div className="row-actions">
          {recording ? (
            <>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => void run(() => s.stopRecord())}
              >
                Dừng và lưu
              </button>
              <button
                type="button"
                className="btn btn-danger-outline"
                disabled={busy}
                onClick={() => setConfirm(true)}
              >
                Bỏ episode
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || saving || !teleop || unstable || liftBlock !== null}
              aria-describedby={
                unstable ? `${id}-unstable` : liftBlock !== null ? `${id}-lift` : undefined
              }
              onClick={start}
            >
              {saving ? 'Đang lưu episode…' : 'Ghi episode'}
            </button>
          )}
        </div>
      )}
      {liftBlock !== null && !recording ? (
        <div className="note" id={`${id}-lift`} role="status" data-testid="record-lift-block">
          <p>{liftBlock}</p>
          {liftState === 'not_homed' ? (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy || (session !== 'idle' && session !== 'teleop')}
              onClick={() => void run(() => s.call('homeLift', undefined))}
            >
              Về gốc lift
            </button>
          ) : null}
        </div>
      ) : null}
      {lite ? <M1LitePanel desc={lite} active={teleop} /> : null}
      {unstable && !recording ? (
        <p
          id={`${id}-unstable`}
          className="hint hint-warn"
          role="status"
          data-testid="record-wait-throttle"
        >
          Chờ nhịp điều khiển ổn định: trình duyệt vừa giảm nhịp tab Platform. Episode ghi lúc này
          sẽ bị bỏ, nên nút Ghi episode mở lại sau vài giây khi nhịp đã đều. Đưa tab Platform lên
          trước và đóng bớt ứng dụng nặng.
        </p>
      ) : null}
    </section>
  );
}

function DatasetPanel({ status }: { readonly status: RecordStatus }) {
  const dataset = useStudio((s) => s.recordLog.datasets.find((d) => d.repoId === status.repoId));
  const liteType = useStudio((s) => isM1Lite(s.devices.follower?.type));
  // Bản gọn: dataset mở với ít hơn 3 camera vẫn ghi được, card ghi rõ camera thiếu.
  const missing = liteType && dataset ? liteMissingCameras(dataset.cameras.map((c) => c.name)) : [];
  const [busy, setBusy] = useState(false);
  const id = useId();
  const canFinalize = status.phase === 'ready';
  return (
    <section className="card record-card" aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`}>Dataset đang mở</h2>
      <dl className="facts">
        <div>
          <dt>Tên</dt>
          <dd className="mono" data-testid="record-repo">
            {status.repoId}
          </dd>
        </div>
        <div>
          <dt>Tần số</dt>
          <dd>{dataset?.fps ?? TELEOP_FPS} fps</dd>
        </div>
        <div>
          <dt>Camera</dt>
          <dd>
            {dataset && dataset.cameras.length > 0
              ? dataset.cameras.map((c) => c.name).join(', ')
              : 'Không có (chỉ vị trí khớp)'}
          </dd>
        </div>
      </dl>
      {missing.length > 0 ? (
        <p className="hint hint-warn" data-testid="record-card-missing-cameras">
          Dataset này thiếu camera {missing.join(', ')} so với bộ 3 camera của Faibot M1 bản gọn.
          Vẫn ghi và nạp được bằng LeRobot, nhưng policy huấn luyện trên dataset đủ 3 camera sẽ
          không chạy được với dataset này.
        </p>
      ) : null}
      {status.recovery &&
      (status.recovery.state === 'recovered' || status.recovery.episodes > 0) ? (
        <p className="note" role="status" data-testid="record-recovery">
          {status.recovery.lostEpisode === null
            ? `Ghi tiếp sau ${status.recovery.episodes} episode đã lưu.`
            : `Ghi tiếp sau ${status.recovery.episodes} episode đã lưu. Episode ${status.recovery.lostEpisode} của lần ghi trước đang dở lúc trang bị đóng nên đã bị loại.`}
        </p>
      ) : null}
      <p className="hint">
        Chốt dataset khi đã ghi đủ: Platform đóng bộ ghi, dataset đọc được bằng LeRobot và tải lên
        được ở màn Dataset.
      </p>
      <div className="row-actions">
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy || !canFinalize}
          onClick={() => {
            setBusy(true);
            void studio()
              .finalizeDataset()
              .finally(() => setBusy(false));
          }}
        >
          Chốt dataset
        </button>
        {!canFinalize ? <span className="hint">Dừng episode đang ghi trước khi chốt.</span> : null}
      </div>
    </section>
  );
}

const OUTCOME_LABEL: Readonly<Record<TakeLog['outcome'], string>> = {
  recording: 'Đang ghi',
  saving: 'Đang lưu',
  saved: SAVED_LABEL,
  discarded: 'Đã bỏ',
};

function TakeTable({ repoId, fps }: { readonly repoId: string; readonly fps: number }) {
  const all = useStudio((s) => s.recordLog.takes);
  const takes = all.filter((t) => t.repoId === repoId);
  if (takes.length === 0) return null;
  return (
    <section className="section" aria-labelledby="takes-h">
      <div className="section-head">
        <h2 id="takes-h">Episode trong phiên này</h2>
        <p className="muted">
          Episode đã lưu xem lại được ở <Link to="/dataset">màn Dataset</Link>.
        </p>
      </div>
      <div className="table-wrap" tabIndex={0} role="region" aria-label="Episode trong phiên này">
        <table className="data" data-testid="record-takes">
          <thead>
            <tr>
              <th scope="col" className="num">
                Episode
              </th>
              <th scope="col">Task</th>
              <th scope="col" className="num">
                Khung
              </th>
              <th scope="col" className="num">
                Thời lượng
              </th>
              <th scope="col">Kết quả</th>
            </tr>
          </thead>
          <tbody>
            {[...takes].reverse().map((t) => (
              <tr key={`${t.index}-${t.outcome}`} data-outcome={t.outcome}>
                <th scope="row" className="num">
                  {t.index}
                </th>
                <td className="cell-wrap">{t.task}</td>
                <td className="num">{t.frames}</td>
                <td className="num">{seconds(t.frames, fps)}</td>
                <td className={t.outcome === 'discarded' ? 'level-warn cell-wrap' : 'cell-wrap'}>
                  {OUTCOME_LABEL[t.outcome]}
                  {t.outcome === 'discarded'
                    ? t.reason
                      ? `: ${errorTextOf(t.reason).title}`
                      : ' (bạn chọn bỏ)'
                    : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** Cảnh báo khi runtime bỏ episode (bóp nhịp, mất khung, mất kết nối…): lý do và việc cần làm. */
function DiscardBanner({ status }: { readonly status: RecordStatus }) {
  const takes = useStudio((s) => s.recordLog.takes);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const last = [...takes].reverse().find((t) => t.repoId === status.repoId);
  const key = last ? `${last.repoId}#${last.index}#${last.reason?.code ?? ''}` : '';
  if (last?.outcome !== 'discarded' || last.reason === undefined || dismissed === key) {
    return null;
  }
  const reason = last.reason;
  const text = errorTextOf(reason);
  return (
    <ErrorBanner
      code={reason.code}
      text={{ ...text, severity: 'warning' }}
      testId="record-discarded"
      onDismiss={() => setDismissed(key)}
    >
      <p className="banner-sub">
        Episode {last.index} đã bị bỏ, không vào dataset. Các episode {SAVED_WORD} vẫn còn nguyên.
      </p>
    </ErrorBanner>
  );
}

export function RecordScreen({
  screen,
  headingRef,
}: {
  readonly screen: Screen;
  readonly headingRef?: Ref<HTMLHeadingElement> | undefined;
}) {
  const arms = useStudio((s) => s.arms);
  const status = useStudio((s) => s.record);
  const storage = useStudio((s) => s.storage);
  const persist = useStudio((s) => s.persist);
  const dataset = useStudio((s) => s.recordLog.datasets.find((d) => d.repoId === s.record?.repoId));
  const liteFollower = isM1Lite(arms.follower?.type);
  // Bản gọn: chế độ không leader chỉ cần follower đã calibrate.
  const ready =
    arms.follower?.calibrated === true && (liteFollower || arms.leader?.calibrated === true);
  const open = status !== null && status.phase !== 'closed';

  useEffect(() => {
    void studio().refreshStorage();
    // Danh sách dataset trên máy để không mở trùng tên một dataset của phiên trước.
    void studio().refreshDisk();
  }, []);

  const lock = lockedFeature(arms.follower?.type, 'record');
  if (lock !== null && !open) {
    return (
      <>
        <PageHead screen={screen} headingRef={headingRef} />
        <FeatureLocked
          title={`Chưa ghi dữ liệu được với ${robotLabel(arms.follower!.type)}`}
          reason={lock}
          testId="record-locked"
        />
      </>
    );
  }

  if (!ready && !open) {
    return (
      <>
        <PageHead screen={screen} headingRef={headingRef} />
        <NeedArm screen={screen} />
      </>
    );
  }

  return (
    <>
      <PageHead screen={screen} headingRef={headingRef}>
        <PhaseBadge status={status} />
      </PageHead>
      <StorageWarning storage={status?.storage ?? storage} />
      <PersistWarning persist={persist} />
      {open ? <DiscardBanner status={status} /> : null}
      {open ? (
        <div className="record-grid">
          <EpisodePanel status={status} />
          <DatasetPanel status={status} />
        </div>
      ) : (
        <OpenForm />
      )}
      {open && status.repoId ? (
        <TakeTable repoId={status.repoId} fps={dataset?.fps ?? TELEOP_FPS} />
      ) : null}
    </>
  );
}
