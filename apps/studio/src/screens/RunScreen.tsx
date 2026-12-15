// SPDX-License-Identifier: Apache-2.0
// Màn Chạy (WP-505): chọn model trên Hugging Face, tải vào bộ nhớ đệm của trình duyệt (có tiến độ), kiểm chữ ký
// policy với tay follower và camera, trạng thái hàng đợi action, dừng. Dừng khẩn luôn ở thanh trên (Shift+Esc).
// Nạp policy vào control.worker và chạy rollout qua C5 rollout (`loadPolicy`, `startRollout`, sự kiện
// `runtime.policy`, `runtime.rollout`); dừng bằng `stop`, dừng khẩn bằng `estop` như mọi phiên.
import {
  lazy,
  Suspense,
  useId,
  useMemo,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type Ref,
} from 'react';
import type { CameraConfig, PolicyLoadPhase, RolloutStatus } from '@faibotic/contracts';
import { createPortal } from 'react-dom';
import { Link } from '../app/router.tsx';
import type { Screen } from '../app/routes.ts';
import { cameras as cameraPipeline } from '../camera/pipeline.ts';
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import { FeatureLocked } from '../components/FeatureLocked.tsx';
import { PolicyEp } from '../components/PolicyEp.tsx';
import { PageHead } from '../components/PageHead.tsx';
import { SimRoom } from '../components/SimRoom.tsx';
import { hubStore } from '../hub/hub-store.ts';
import { errorTextOf } from '../i18n/errors.vi.ts';
import { ENTRY_RELEASE_NOTE, fmt } from '../i18n/ui.vi.ts';
import { TELEOP_FPS } from '../runtime/joint-map.ts';
import { lockedFeature, robotLabel } from '../runtime/robots.ts';
import { studio, useStudio } from '../runtime/use-studio.ts';
import { RunController, checkCompat, type ModelState } from '../run/run-store.ts';
import { PLATFORM_TRIAL } from '../trial/flag.ts';
import { SAMPLE_REPO, sampleFetch, sampleHubUrl } from '../trial/sample-policy.ts';
import { formatBytes } from './storage.tsx';

const TwinView = lazy(() => import('../twin/TwinView.tsx').then((m) => ({ default: m.TwinView })));
const M1TwinView = lazy(() =>
  import('../twin/M1TwinView.tsx').then((m) => ({ default: m.M1TwinView })),
);

/**
 * Nhịp vẽ twin ở màn Chạy: đủ để thấy tay chuyển động, nhường GPU cho policy và ảnh camera. Lúc đang nạp policy
 * thì giữ nguyên hình (0) để tự kiểm đo tốc độ suy luận không bị twin chen.
 */
const RUN_TWIN_HZ = 5;

/**
 * Phòng chạy: twin của follower, trạng thái vòng, camera. Nút Nạp policy, Bắt đầu chạy, Dừng của thẻ "Chạy trên tay
 * follower" hiện ở thanh điều khiển của phòng (portal vào `slot`); chưa có follower thì không có phòng, nút ở lại thẻ.
 */
function RunRoom({
  followerType,
  slot,
}: {
  readonly followerType: string | undefined;
  readonly slot: (el: HTMLDivElement | null) => void;
}) {
  const session = useStudio((s) => s.session);
  const policy = useStudio((s) => s.policy);
  if (followerType === undefined) return null;
  const running = session === 'rollout';
  // Policy đang nạp, đã nạp hoặc đang chạy: camera dành cho policy, tạm ẩn xem trước (xem `CameraDock`).
  const phase = policy?.phase ?? 'empty';
  const holdPreview = running || (phase !== 'empty' && phase !== 'failed');
  const loading = phase === 'session' || phase === 'warmup' || phase === 'self_test';
  const twinHz = loading ? 0 : RUN_TWIN_HZ;
  return (
    <SimRoom
      label="Phòng chạy policy"
      targetHz={TELEOP_FPS}
      cameraPaused={
        holdPreview
          ? 'Tạm ẩn xem trước camera khi đã nạp policy, để policy nhận ảnh đúng nhịp.'
          : undefined
      }
      scene={
        <Suspense fallback={<div className="twin card twin-stage">Đang nạp mô hình 3D…</div>}>
          {followerType === 'faibot_m1' ? (
            <M1TwinView maxHz={twinHz} />
          ) : (
            <TwinView maxHz={twinHz} />
          )}
        </Suspense>
      }
      controls={
        <>
          <p className="simroom-phase mono" data-testid="run-room-phase">
            {running
              ? 'Đang chạy policy'
              : policy?.phase === 'ready'
                ? 'Policy đã nạp'
                : 'Chưa chạy'}
          </p>
          <div className="simroom-actions" ref={slot} />
        </>
      }
    />
  );
}

let shared: RunController | null = null;
function runController(): RunController {
  shared ??= PLATFORM_TRIAL
    ? trialController()
    : new RunController({
        fetch: (url, init) => hubStore().auth.fetch(url, init),
        caches: globalThis.caches,
      });
  return shared;
}

/** Bản dùng thử: chỉ tải policy mẫu đóng kèm bản build, cùng origin. */
function trialController(): RunController {
  const base = import.meta.env.BASE_URL;
  const hubUrl = sampleHubUrl(location.origin, base);
  const assets = `${location.origin}${base.replace(/\/+$/, '')}/demo/policy-mau`;
  return new RunController({
    fetch: sampleFetch(hubUrl, assets, (url, init) => fetch(url, init)),
    caches: globalThis.caches,
    hubUrl,
  });
}

/** Bản dùng thử: thay ô chọn repo trên Hugging Face bằng policy mẫu. */
function SampleModelCard({ model }: { readonly model: ModelState }) {
  const id = useId();
  const busy = model.phase === 'resolving' || model.phase === 'downloading';
  return (
    <section className="card run-card" aria-labelledby={`${id}-h`} data-testid="run-sample">
      <div className="device-head">
        <h2 id={`${id}-h`}>Policy mẫu</h2>
        <p className="chip" role="status" data-testid="run-model-phase" data-phase={model.phase}>
          {PHASE_TEXT[model.phase]}
        </p>
      </div>
      <p className="note" data-testid="run-sample-note">
        Đây là policy mẫu, không phải policy đã train: model ACT tí hon cùng chữ ký vào ra, không có
        trọng số học, chỉ lắc nhẹ từng khớp quanh tư thế hiện tại. Dùng để thử luồng nạp và chạy
        policy trên robot ảo SO-101, cần hai camera tên <span className="mono">front</span> và{' '}
        <span className="mono">wrist</span>.
      </p>
      <div className="row-actions">
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy}
          onClick={() => void runController().load(SAMPLE_REPO, 'main')}
        >
          {busy ? 'Đang nạp…' : 'Dùng policy mẫu'}
        </button>
      </div>
    </section>
  );
}

function useModel(): ModelState {
  const c = runController();
  return useSyncExternalStore(c.subscribe, c.getSnapshot, c.getSnapshot);
}

/** Lần gần nhất camera.worker không trả được ảnh cho policy (cỡ vượt trần, cỡ sai, vẽ lỗi). */
function useImageRefusal() {
  const p = cameraPipeline();
  const snap = useSyncExternalStore(p.subscribe, p.getSnapshot, p.getSnapshot);
  return snap.imageRefusal;
}

const REFUSAL_TEXT = {
  too_large: 'Ảnh policy cần lớn hơn trần 1920 x 1080. Chọn model dùng ảnh nhỏ hơn.',
  bad_size:
    'Cỡ ảnh trong chữ ký model không hợp lệ. Model có thể đã hỏng; tải lại hoặc chọn model khác.',
  render_failed:
    'Không đổi được khung camera sang ảnh cho policy. Thử mở lại camera ở màn Thiết bị.',
} as const;

/** Camera đang chạy (kích thước khung thật; chưa báo thì 0). */
function useCameras(): readonly CameraConfig[] {
  const p = cameraPipeline();
  const snap = useSyncExternalStore(p.subscribe, p.getSnapshot, p.getSnapshot);
  return snap.cameras
    .filter((c) => c.error === null)
    .map((c) => ({
      name: c.name,
      width: c.report?.width ?? 0,
      height: c.report?.height ?? 0,
      fps: TELEOP_FPS,
    }));
}

const PHASE_TEXT: Readonly<Record<ModelState['phase'], string>> = {
  idle: 'Chưa chọn model',
  resolving: 'Đang tìm commit…',
  downloading: 'Đang tải model…',
  ready: 'Model sẵn sàng',
  error: 'Không tải được model',
};

function ModelCard({ model }: { readonly model: ModelState }) {
  const id = useId();
  const run = runController();
  const [repo, setRepo] = useState(model.repo ?? '');
  const [rev, setRev] = useState('main');
  const [tried, setTried] = useState(false);
  const inputError = RunController.checkInput(repo.trim(), rev.trim());
  const busy = model.phase === 'resolving' || model.phase === 'downloading';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (inputError !== null) return;
    void run.load(repo.trim(), rev.trim());
  };
  const p = model.progress;
  return (
    <form className="card run-card" aria-labelledby={`${id}-h`} onSubmit={submit} noValidate>
      <div className="device-head">
        <h2 id={`${id}-h`}>Chọn model</h2>
        <p className="chip" role="status" data-testid="run-model-phase" data-phase={model.phase}>
          {PHASE_TEXT[model.phase]}
        </p>
      </div>
      <div className="form-row">
        <label htmlFor={`${id}-repo`}>Repo model trên Hugging Face</label>
        <input
          id={`${id}-repo`}
          className="input mono"
          value={repo}
          onChange={(e) => setRepo(e.target.value)}
          placeholder="lab-robot/act-gap-khoi"
          autoCapitalize="off"
          spellCheck={false}
          aria-invalid={(tried && inputError !== null) || undefined}
          aria-describedby={`${id}-repo-help`}
        />
        <p
          id={`${id}-repo-help`}
          className={tried && inputError !== null ? 'hint hint-error' : 'hint'}
        >
          {tried && inputError !== null
            ? inputError
            : 'Repo có model.onnx và model.policy.json, ví dụ kết quả của màn Train.'}
        </p>
      </div>
      <div className="form-row">
        <label htmlFor={`${id}-rev`}>Nhánh hoặc commit</label>
        <input
          id={`${id}-rev`}
          className="input mono"
          value={rev}
          onChange={(e) => setRev(e.target.value)}
          autoCapitalize="off"
          spellCheck={false}
          aria-describedby={`${id}-rev-help`}
        />
        <p id={`${id}-rev-help`} className="hint">
          Platform ghim model theo mã commit để lần sau dùng bản đã tải, không tải lại.
        </p>
      </div>
      {busy && p !== null ? (
        <div className="meter" data-testid="run-progress">
          <progress
            {...(p.total !== null ? { max: p.total } : {})}
            value={p.total !== null ? p.loaded : undefined}
            aria-label={`Tiến độ tải ${p.file}`}
          />
          <span className="muted">
            {formatBytes(p.loaded)}
            {p.total !== null ? ` / ${formatBytes(p.total)}` : ''}
          </span>
        </div>
      ) : null}
      <div className="row-actions">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? 'Đang tải…' : 'Tải model'}
        </button>
        {busy ? (
          <button type="button" className="btn btn-secondary" onClick={() => run.cancel()}>
            Huỷ tải
          </button>
        ) : null}
      </div>
    </form>
  );
}

function SpecCard({ model }: { readonly model: ModelState }) {
  const id = useId();
  const cameras = useCameras();
  const spec = model.spec;
  const issues = useMemo(
    () => (spec === null ? [] : checkCompat(spec, { fps: TELEOP_FPS, cameras })),
    [spec, cameras],
  );
  if (spec === null || model.repo === null || model.revision === null) return null;
  const bytes = model.progress?.loaded ?? null;
  return (
    <section className="card run-card" aria-labelledby={`${id}-h`} data-testid="run-spec">
      <h2 id={`${id}-h`}>Model đã tải</h2>
      <dl className="facts">
        <div>
          <dt>Repo</dt>
          <dd className="mono">{model.repo}</dd>
        </div>
        <div>
          <dt>Commit</dt>
          <dd className="mono" data-testid="run-commit">
            {model.revision.slice(0, 12)}
          </dd>
        </div>
        <div>
          <dt>Loại policy</dt>
          <dd className="mono">{spec.policyType}</dd>
        </div>
        <div>
          <dt>Tần số</dt>
          <dd>{spec.fps} fps</dd>
        </div>
        <div>
          <dt>Cụm hành động</dt>
          <dd>
            {spec.chunkSize} bước, chạy {spec.nActionSteps} bước mỗi lần xin
          </dd>
        </div>
        <div>
          <dt>Camera</dt>
          <dd data-testid="run-cameras">
            {spec.cameras.length === 0
              ? 'Không dùng'
              : spec.cameras.map((c) => `${c.name} ${c.width}×${c.height}`).join(', ')}
          </dd>
        </div>
        <div>
          <dt>Dung lượng</dt>
          <dd>
            {bytes !== null ? formatBytes(bytes) : '–'}
            {model.fromCache ? ' (có sẵn trên máy)' : ''}
          </dd>
        </div>
      </dl>
      {issues.length === 0 ? (
        <p className="note" data-testid="run-compat-ok">
          Chữ ký policy khớp tay SO-101, tần số {TELEOP_FPS} fps và camera đang chạy.
        </p>
      ) : (
        <ul className="issue-list" data-testid="run-compat">
          {issues.map((i) => (
            <li key={i.text} className={i.level === 'error' ? 'hint hint-error' : 'hint hint-warn'}>
              <strong>{i.level === 'error' ? 'Chưa chạy được: ' : 'Lưu ý: '}</strong>
              {i.text}
            </li>
          ))}
        </ul>
      )}
      {issues.some((i) => i.level === 'error') ? (
        <p className="hint">
          Thêm hoặc đặt lại tên camera ở <Link to="/thiet-bi">màn Thiết bị</Link>.
        </p>
      ) : null}
    </section>
  );
}

const POLICY_TEXT: Readonly<Record<PolicyLoadPhase, string>> = {
  empty: 'Chưa nạp policy',
  session: 'Đang mở model…',
  warmup: 'Đang khởi động…',
  self_test: 'Đang tự kiểm…',
  ready: 'Policy sẵn sàng',
  failed: 'Nạp policy lỗi',
};

function QueueStats({ view }: { readonly view: RolloutStatus | null }) {
  const v = (x: number | null | undefined, unit = ''): string =>
    x === null || x === undefined ? '–' : `${fmt(x, 0)}${unit}`;
  return (
    <dl className="stats" data-testid="run-queue">
      <div>
        <dt>Hàng đợi action</dt>
        <dd data-testid="run-queue-now">{v(view?.queue, ' bước')}</dd>
      </div>
      <div>
        <dt>Hàng đợi thấp nhất</dt>
        <dd data-testid="run-queue-min">{v(view?.minQueue, ' bước')}</dd>
      </div>
      <div>
        <dt>Tick cạn hàng đợi</dt>
        <dd data-testid="run-starved">{v(view?.starvedTicks)}</dd>
      </div>
      <div>
        <dt>Suy luận p95</dt>
        <dd>{v(view?.inferP95Ms, ' ms')}</dd>
      </div>
    </dl>
  );
}

function RolloutCard({
  model,
  slot,
}: {
  readonly model: ModelState;
  readonly slot: HTMLElement | null;
}) {
  const id = useId();
  const s = studio();
  const follower = useStudio((x) => x.arms.follower);
  const session = useStudio((x) => x.session);
  const policy = useStudio((x) => x.policy);
  const rollout = useStudio((x) => x.rollout);
  const cameras = useCameras();
  const refusal = useImageRefusal();
  const [busy, setBusy] = useState(false);
  const compat = useMemo(
    () => (model.spec === null ? [] : checkCompat(model.spec, { fps: TELEOP_FPS, cameras })),
    [model.spec, cameras],
  );
  const phase = policy?.phase ?? 'empty';
  const loading = phase === 'session' || phase === 'warmup' || phase === 'self_test';
  const same = policy?.repo === model.repo && policy?.revision === model.revision;
  const loadedHere = phase === 'ready' && same;
  const running = session === 'rollout';
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };
  const load = () =>
    run(async () => {
      if (model.repo === null || model.revision === null) return;
      // Một cổng policy chỉ nạp một model: đổi model thì gỡ model cũ trước, main trao cổng mới.
      await s.loadPolicy(
        { repo: model.repo, revision: model.revision },
        phase !== 'empty' && !same,
      );
    });
  const reasons: string[] = [];
  if (model.phase !== 'ready') reasons.push('Tải một model ở bên cạnh trước.');
  else if (!loadedHere) reasons.push('Nạp policy vào vòng điều khiển trước.');
  if (follower?.calibrated !== true)
    reasons.push('Cần tay follower (thật hoặc robot ảo) đã calibrate ở màn Thiết bị.');
  if (compat.some((c) => c.level === 'error'))
    reasons.push('Sửa các mục "Chưa chạy được" ở thẻ Model đã tải.');
  if (session !== 'idle' && !running)
    reasons.push('Dừng phiên đang chạy (teleop, ghi, calibrate) trước.');
  const actions = (
    <div className="row-actions">
      {model.phase === 'ready' && !loadedHere ? (
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy || loading || session !== 'idle'}
          onClick={() => void load()}
        >
          {loading ? 'Đang nạp policy…' : 'Nạp policy'}
        </button>
      ) : null}
      {running ? (
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy}
          onClick={() => void run(() => s.tryCall('stop', undefined))}
        >
          Dừng
        </button>
      ) : (
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || reasons.length > 0}
          aria-describedby={reasons.length > 0 ? `${id}-why` : undefined}
          onClick={() => void run(() => s.tryCall('startRollout', {}))}
        >
          Bắt đầu chạy
        </button>
      )}
    </div>
  );
  return (
    <section
      className="card run-card"
      id="chay-follower"
      aria-labelledby={`${id}-h`}
      data-testid="run-rollout"
    >
      <div className="device-head">
        <h2 id={`${id}-h`}>Chạy trên tay follower</h2>
        <p className="chip" role="status" data-testid="run-policy-phase" data-phase={phase}>
          {running
            ? rollout?.phase === 'priming'
              ? 'Đang chờ cụm action đầu'
              : 'Đang chạy policy'
            : POLICY_TEXT[phase]}
        </p>
      </div>
      <p className="muted">
        Lệnh của policy đi qua cùng lớp an toàn như teleop: giới hạn bước, kẹp biên khớp, watchdog
        và dừng khẩn. Lần đầu nên chạy trên robot ảo.
      </p>
      {policy?.phase === 'ready' ? <PolicyEp selfTest={policy.selfTest} /> : null}
      {policy?.phase === 'failed' && policy.error ? (
        <ErrorBanner
          code={policy.error.code}
          text={errorTextOf(policy.error)}
          testId="run-policy-error"
        />
      ) : null}
      {refusal ? (
        <ErrorBanner
          code="camera.unsupported"
          text={{
            title: `Camera ${refusal.camera} không cấp được ảnh cho policy`,
            hint: REFUSAL_TEXT[refusal.reason],
            severity: 'error',
          }}
          detail={`${refusal.width}x${refusal.height}`}
          testId="run-image-refused"
        />
      ) : null}
      <QueueStats view={rollout} />
      {rollout?.phase === 'closed' && rollout.lastError ? (
        <ErrorBanner
          code={rollout.lastError.code}
          text={errorTextOf(rollout.lastError)}
          testId="run-rollout-error"
        />
      ) : null}
      {slot ? (
        <>
          {createPortal(actions, slot)}
          <p className="muted" data-testid="run-actions-moved">
            Nút Nạp policy, Bắt đầu chạy và Dừng nằm ở thanh dưới khung 3D.
          </p>
        </>
      ) : (
        actions
      )}
      {!running ? (
        <p className="muted" data-testid="run-entry-note">
          {ENTRY_RELEASE_NOTE}
        </p>
      ) : null}
      {reasons.length > 0 && !running ? (
        <ul id={`${id}-why`} className="issue-list" data-testid="run-blocked">
          {reasons.map((r) => (
            <li key={r} className="hint">
              {r}
            </li>
          ))}
        </ul>
      ) : null}
      <p className="note run-estop-note">
        Dừng khẩn ở góc trên luôn bấm được, kể cả bằng bàn phím: <kbd>Shift</kbd> + <kbd>Esc</kbd> ở
        mọi màn.
      </p>
    </section>
  );
}

export function RunScreen({
  screen,
  headingRef,
}: {
  readonly screen: Screen;
  readonly headingRef?: Ref<HTMLHeadingElement> | undefined;
}) {
  const model = useModel();
  const followerType = useStudio((s) => s.arms.follower?.type);
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const lock = lockedFeature(followerType, 'run');
  if (lock !== null) {
    return (
      <>
        <PageHead screen={screen} headingRef={headingRef} />
        <FeatureLocked
          title={`Chưa chạy policy được với ${robotLabel(followerType!)}`}
          reason={lock}
          testId="run-locked"
        />
      </>
    );
  }
  return (
    <>
      <PageHead screen={screen} headingRef={headingRef} />
      {model.error !== null ? (
        <ErrorBanner
          code={model.error.code}
          text={errorTextOf(model.error)}
          onDismiss={() => runController().clearError()}
          testId="run-error"
        />
      ) : null}
      <RunRoom followerType={followerType} slot={setSlot} />
      <div className="run-grid">
        <div className="run-col">
          {PLATFORM_TRIAL ? <SampleModelCard model={model} /> : <ModelCard model={model} />}
          <SpecCard model={model} />
        </div>
        <RolloutCard model={model} slot={followerType === undefined ? null : slot} />
      </div>
    </>
  );
}
