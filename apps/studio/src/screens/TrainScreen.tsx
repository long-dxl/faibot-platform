// SPDX-License-Identifier: Apache-2.0
// Màn Train (WP-405): đăng nhập Hugging Face (token chỉ trong bộ nhớ tab), form train (dataset, repo model,
// số bước, loại máy, thời gian tối đa), ước chi phí trần trước khi chạy và xác nhận chi, theo dõi pha, loss và
// log, huỷ job. Gọi API Jobs thẳng từ trình duyệt qua `TrainService` (C12); không có relay.
import type {
  ContractError,
  HubSession,
  TrainCostEstimate,
  TrainHardware,
  TrainJob,
  TrainJobStage,
} from '@faibotic/contracts';
import { TRAIN_MAX_TIMEOUT_SECONDS } from '@faibotic/contracts';
import { createTrainService } from '@faibotic/train';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type Ref,
} from 'react';
import { Link } from '../app/router.tsx';
import type { Screen } from '../app/routes.ts';
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import { PageHead } from '../components/PageHead.tsx';
import { hubStore, type HubState } from '../hub/hub-store.ts';
import { CAPABILITY_LABEL, errorTextOf } from '../i18n/errors.vi.ts';
import { fmt } from '../i18n/ui.vi.ts';
import { useStudio } from '../runtime/use-studio.ts';
import { TRAIN_SCRIPTS } from '../train/config.ts';
import { PLATFORM_TRIAL } from '../trial/flag.ts';
import { TrialTrain } from '../trial/TrialTrain.tsx';
import {
  TrainController,
  defaultOutputRepo,
  isTerminal,
  type JobView,
  type LossPoint,
  type TrainState,
} from '../train/train-store.ts';

const STAGE_LABEL: Readonly<Record<TrainJobStage, string>> = {
  SCHEDULING: 'Đang chờ máy',
  RUNNING: 'Đang chạy',
  COMPLETED: 'Đã xong',
  CANCELED: 'Đã huỷ',
  ERROR: 'Lỗi',
  DELETED: 'Đã xoá',
};

const REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;

/** Số tiền USD kiểu Việt: dấu phẩy thập phân. */
function usd(v: number): string {
  return `${fmt(v, v < 0.01 && v > 0 ? 4 : 2)} USD`;
}

function useHub(): HubState {
  const s = hubStore();
  return useSyncExternalStore(s.subscribe, s.getSnapshot, s.getSnapshot);
}

function useTrain(ctl: TrainController): TrainState {
  return useSyncExternalStore(ctl.subscribe, ctl.getSnapshot, ctl.getSnapshot);
}

/** Tên quyền còn thiếu (`detail.missing`) bằng tiếng Việt. */
function missingText(e: ContractError): string | null {
  const m = e.detail?.['missing'];
  if (typeof m !== 'string' || m === '') return null;
  return m
    .split(',')
    .map((c) => CAPABILITY_LABEL[c] ?? c)
    .join(', ');
}

function CodedError({
  error,
  onDismiss,
  testId,
}: {
  readonly error: ContractError;
  readonly onDismiss: () => void;
  readonly testId: string;
}) {
  const missing = missingText(error);
  const ns = error.detail?.['namespace'];
  return (
    <ErrorBanner
      code={error.code}
      text={errorTextOf(error)}
      onDismiss={onDismiss}
      testId={testId}
      detail={typeof ns === 'string' ? `namespace ${ns}` : undefined}
    >
      {missing ? <p className="banner-sub">Quyền còn thiếu: {missing}.</p> : null}
    </ErrorBanner>
  );
}

// ---------- Đăng nhập ----------

function SignIn({ hub }: { readonly hub: HubState }) {
  const store = hubStore();
  const id = useId();
  const [org, setOrg] = useState('');
  const [token, setToken] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const t = token;
    // Xoá ô nhập ngay: token chỉ còn trong HubAuth (bộ nhớ của tab).
    setToken('');
    void store.useOrgToken(t.trim(), org.trim());
  };
  const oauth = async () => {
    const url = await store.beginOAuth(`${location.origin}/train`);
    if (url !== undefined) location.assign(url);
  };
  return (
    <section className="card train-card" aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`}>Đăng nhập Hugging Face</h2>
      <p className="muted">
        Job train chạy trên máy của Hugging Face và tính tiền vào tài khoản bạn đăng nhập. Token chỉ
        giữ trong tab này, không lưu xuống máy; tải lại trang thì phải đăng nhập lại.
      </p>
      {store.oauthEnabled ? (
        <div className="row-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={hub.busy}
            onClick={() => void oauth()}
          >
            Đăng nhập bằng tài khoản cá nhân
          </button>
        </div>
      ) : null}
      <form onSubmit={submit} autoComplete="off" data-testid="hub-token-form">
        <h3 className="form-title">Dùng token của tổ chức</h3>
        <div className="form-row">
          <label htmlFor={`${id}-org`}>Tên tổ chức trên Hugging Face</label>
          <input
            id={`${id}-org`}
            className="input mono"
            value={org}
            onChange={(e) => setOrg(e.target.value)}
            placeholder="lab-robot"
            autoCapitalize="off"
            spellCheck={false}
            required
          />
        </div>
        <div className="form-row">
          <label htmlFor={`${id}-token`}>Token fine-grained</label>
          <input
            id={`${id}-token`}
            className="input mono"
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            aria-describedby={`${id}-token-help`}
            required
          />
          <p id={`${id}-token-help`} className="hint">
            Token cấp cho tổ chức, có quyền đọc và ghi repo và quyền Jobs (write). Bắt đầu bằng hf_.
          </p>
        </div>
        <button type="submit" className="btn btn-primary" disabled={hub.busy}>
          {hub.busy ? 'Đang kiểm quyền…' : 'Dùng token'}
        </button>
      </form>
    </section>
  );
}

function SessionCard({ session }: { readonly session: HubSession }) {
  const id = useId();
  return (
    <section className="card train-card" aria-labelledby={`${id}-h`} data-testid="hub-session">
      <div className="device-head">
        <h2 id={`${id}-h`}>Tài khoản Hugging Face</h2>
        <button type="button" className="btn btn-secondary" onClick={() => hubStore().logout()}>
          Đăng xuất
        </button>
      </div>
      <dl className="facts">
        <div>
          <dt>Namespace</dt>
          <dd className="mono" data-testid="hub-namespace">
            {session.namespace}
          </dd>
        </div>
        <div>
          <dt>Cách đăng nhập</dt>
          <dd>{session.mode === 'oauth' ? 'Tài khoản cá nhân (OAuth)' : 'Token của tổ chức'}</dd>
        </div>
        <div>
          <dt>Người dùng</dt>
          <dd className="mono">{session.username}</dd>
        </div>
      </dl>
    </section>
  );
}

// ---------- Form train ----------

interface FormValues {
  dataset: string;
  outputRepo: string;
  steps: string;
  batchSize: string;
  flavor: string;
  minutes: string;
}

function intIn(v: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(v.trim())) return null;
  const n = Number(v);
  return n >= min && n <= max ? n : null;
}

function TrainForm({
  ctl,
  state,
  session,
}: {
  readonly ctl: TrainController;
  readonly state: TrainState;
  readonly session: HubSession;
}) {
  const id = useId();
  const local = useStudio((s) => s.recordLog.datasets);
  const [v, setV] = useState<FormValues>({
    dataset: '',
    outputRepo: '',
    steps: '5000',
    batchSize: '8',
    flavor: 't4-small',
    minutes: '40',
  });
  const [outTouched, setOutTouched] = useState(false);
  const [agree, setAgree] = useState(false);
  const [estimate, setEstimate] = useState<TrainCostEstimate | null>(null);
  const [tried, setTried] = useState(false);
  const hardware: readonly TrainHardware[] = state.hardware ?? [];

  const minutes = intIn(v.minutes, 1, TRAIN_MAX_TIMEOUT_SECONDS / 60);
  const steps = intIn(v.steps, 1, 10_000_000);
  const batch = intIn(v.batchSize, 1, 1024);
  const datasetOk = REPO.test(v.dataset.trim());
  const outputRepo = outTouched
    ? v.outputRepo.trim()
    : defaultOutputRepo(session.namespace, v.dataset.trim());
  const outNs = outputRepo.split('/')[0] ?? '';
  const outOk = REPO.test(outputRepo) && outNs.toLowerCase() === session.namespace.toLowerCase();
  const flavorKnown = hardware.some((h) => h.name === v.flavor);

  // Ước chi phí mỗi khi đổi loại máy hoặc thời gian; đổi số tiền thì phải xác nhận lại.
  useEffect(() => {
    setAgree(false);
    if (minutes === null || !flavorKnown) {
      setEstimate(null);
      return;
    }
    let live = true;
    void ctl.estimate(v.flavor, minutes * 60).then((e) => {
      if (live) setEstimate(e);
    });
    return () => {
      live = false;
    };
  }, [ctl, v.flavor, minutes, flavorKnown]);

  const set = (k: keyof FormValues) => (e: { target: { value: string } }) =>
    setV((old) => ({ ...old, [k]: e.target.value }));

  const valid =
    datasetOk && outOk && minutes !== null && steps !== null && batch !== null && flavorKnown;
  const canCreate = valid && agree && estimate !== null && TRAIN_SCRIPTS !== null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (!canCreate || minutes === null || steps === null || batch === null) return;
    void ctl.create({
      policy: 'act',
      dataset: v.dataset.trim(),
      outputRepo,
      steps,
      batchSize: batch,
      flavor: v.flavor,
      timeoutSeconds: minutes * 60,
    });
  };

  const err = (bad: boolean, show: boolean) => (bad && (show || tried) ? true : undefined);
  const uploaded = local.filter((d) => d.upload.state === 'done').map((d) => d.repoId);

  return (
    <form className="card train-card" aria-labelledby={`${id}-h`} onSubmit={submit} noValidate>
      <h2 id={`${id}-h`}>Train policy ACT</h2>
      <div className="train-fields">
        <div className="form-row">
          <label htmlFor={`${id}-ds`}>Dataset trên Hugging Face</label>
          <input
            id={`${id}-ds`}
            className="input mono"
            value={v.dataset}
            onChange={set('dataset')}
            placeholder={`${session.namespace}/gap-khoi`}
            list={uploaded.length > 0 ? `${id}-ds-list` : undefined}
            autoCapitalize="off"
            spellCheck={false}
            aria-invalid={err(!datasetOk, v.dataset !== '')}
            aria-describedby={`${id}-ds-help`}
          />
          {uploaded.length > 0 ? (
            <datalist id={`${id}-ds-list`}>
              {uploaded.map((r) => (
                <option key={r} value={r} />
              ))}
            </datalist>
          ) : null}
          <p
            id={`${id}-ds-help`}
            className={err(!datasetOk, v.dataset !== '') ? 'hint hint-error' : 'hint'}
          >
            {err(!datasetOk, v.dataset !== '')
              ? 'Tên cần dạng <namespace>/<tên>, ví dụ lab-robot/gap-khoi.'
              : 'Dataset LeRobot v3.0 đã tải lên ở màn Dataset.'}
          </p>
        </div>
        <div className="form-row">
          <label htmlFor={`${id}-out`}>Repo nhận model</label>
          <input
            id={`${id}-out`}
            className="input mono"
            value={outputRepo}
            onChange={(e) => {
              setOutTouched(true);
              set('outputRepo')(e);
            }}
            autoCapitalize="off"
            spellCheck={false}
            aria-invalid={err(!outOk, outputRepo !== '')}
            aria-describedby={`${id}-out-help`}
          />
          <p
            id={`${id}-out-help`}
            className={err(!outOk, outputRepo !== '') ? 'hint hint-error' : 'hint'}
          >
            {err(!outOk, outputRepo !== '')
              ? `Repo phải thuộc ${session.namespace}, dạng ${session.namespace}/<tên>.`
              : `Repo riêng tư dưới ${session.namespace}; có model.onnx để chạy ở màn Chạy.`}
          </p>
        </div>
        <div className="form-row">
          <label htmlFor={`${id}-steps`}>Số bước train</label>
          <input
            id={`${id}-steps`}
            className="input"
            inputMode="numeric"
            value={v.steps}
            onChange={set('steps')}
            aria-invalid={err(steps === null, true)}
            aria-describedby={`${id}-steps-help`}
          />
          <p id={`${id}-steps-help`} className={steps === null ? 'hint hint-error' : 'hint'}>
            {steps === null ? 'Nhập số nguyên dương.' : 'Số lần cập nhật trọng số của ACT.'}
          </p>
        </div>
        <div className="form-row">
          <label htmlFor={`${id}-batch`}>Batch size</label>
          <input
            id={`${id}-batch`}
            className="input"
            inputMode="numeric"
            value={v.batchSize}
            onChange={set('batchSize')}
            aria-invalid={err(batch === null, true)}
            aria-describedby={`${id}-batch-help`}
          />
          <p id={`${id}-batch-help`} className={batch === null ? 'hint hint-error' : 'hint'}>
            {batch === null ? 'Nhập số nguyên từ 1 tới 1024.' : 'Số mẫu mỗi bước.'}
          </p>
        </div>
        <div className="form-row">
          <label htmlFor={`${id}-flavor`}>Loại máy</label>
          <select
            id={`${id}-flavor`}
            className="input"
            value={v.flavor}
            onChange={set('flavor')}
            disabled={state.hardware === null}
          >
            {state.hardware === null ? <option value={v.flavor}>Đang tải danh sách…</option> : null}
            {hardware.map((h) => (
              <option key={h.name} value={h.name}>
                {h.prettyName} · {usd(h.costPerMinuteUsd * 60)}/giờ
              </option>
            ))}
          </select>
        </div>
        <div className="form-row">
          <label htmlFor={`${id}-min`}>Thời gian tối đa (phút)</label>
          <input
            id={`${id}-min`}
            className="input"
            inputMode="numeric"
            value={v.minutes}
            onChange={set('minutes')}
            aria-invalid={err(minutes === null, true)}
            aria-describedby={`${id}-min-help`}
          />
          <p id={`${id}-min-help`} className={minutes === null ? 'hint hint-error' : 'hint'}>
            {minutes === null
              ? `Nhập số phút từ 1 tới ${TRAIN_MAX_TIMEOUT_SECONDS / 60}.`
              : 'Hugging Face dừng cứng job ở mốc này. Tính cả lúc tải image (khoảng 5 GB), cài LeRobot, train và xuất ONNX.'}
          </p>
        </div>
      </div>
      <div className="cost" data-testid="train-cost" aria-live="polite">
        {estimate !== null ? (
          <>
            <p className="cost-value">
              Chi phí tối đa: <strong>{usd(estimate.maxCostUsd)}</strong>
            </p>
            <p className="hint">
              {fmt(estimate.timeoutSeconds / 60, 0)} phút × {usd(estimate.costPerMinuteUsd * 60)}
              /giờ. Job xong sớm thì chỉ tính phần đã chạy. Giá đọc từ Hugging Face lúc mở màn này.
            </p>
          </>
        ) : (
          <p className="hint">Chọn loại máy và thời gian tối đa để xem chi phí.</p>
        )}
      </div>
      <ul className="check-list">
        <li>
          <label>
            <input
              type="checkbox"
              checked={agree}
              disabled={estimate === null}
              onChange={(e) => setAgree(e.target.checked)}
            />
            {estimate !== null
              ? `Đồng ý chi tối đa ${usd(estimate.maxCostUsd)} trên tài khoản ${session.namespace}`
              : 'Đồng ý mức chi tối đa'}
          </label>
        </li>
      </ul>
      {TRAIN_SCRIPTS === null ? (
        <p className="hint hint-warn" id={`${id}-noscripts`} data-testid="train-no-scripts">
          Bản Platform này chưa gắn kịch bản job đã phát hành nên chưa tạo được job. Ước chi phí vẫn
          dùng được.
        </p>
      ) : null}
      <div className="row-actions">
        <button
          type="submit"
          className="btn btn-primary"
          disabled={state.busy === 'create' || TRAIN_SCRIPTS === null}
          aria-describedby={TRAIN_SCRIPTS === null ? `${id}-noscripts` : undefined}
        >
          {state.busy === 'create' ? 'Đang tạo job…' : 'Tạo job train'}
        </button>
        {tried && valid && !agree ? (
          <span className="hint hint-error" role="alert">
            Đánh dấu đồng ý mức chi tối đa trước khi tạo job.
          </span>
        ) : null}
        {tried && !valid ? (
          <span className="hint hint-error" role="alert">
            Sửa các ô được đánh dấu rồi tạo job.
          </span>
        ) : null}
      </div>
    </form>
  );
}

// ---------- Job ----------

const W = 600;
const H = 140;

function LossChart({ points }: { readonly points: readonly LossPoint[] }) {
  const last = points.at(-1);
  if (last === undefined) {
    return <p className="hint">Chưa có số liệu loss: dòng đầu tiên xuất hiện sau vài trăm bước.</p>;
  }
  const first = points[0] as LossPoint;
  const maxStep = Math.max(1, last.step);
  const maxLoss = Math.max(...points.map((p) => p.loss), 1e-9);
  const d = points
    .map((p, i) => {
      const x = (p.step / maxStep) * (W - 8) + 4;
      const y = H - 4 - (p.loss / maxLoss) * (H - 8);
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  const summary = `Loss từ ${fmt(first.loss, 3)} ở bước ${first.step} còn ${fmt(last.loss, 3)} ở bước ${last.step}.`;
  return (
    <svg
      className="chart"
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={`Đồ thị loss theo bước. ${summary}`}
      data-testid="train-loss-chart"
    >
      <path className="chart-hz" d={d} />
    </svg>
  );
}

function CancelConfirm({
  job,
  onConfirm,
  onCancel,
}: {
  readonly job: TrainJob;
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
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.shiftKey) {
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <h3 id={`${id}-t`}>Huỷ job train?</h3>
      <p id={`${id}-d`}>
        Job <span className="mono">{job.id}</span> dừng ngay, không có model. Phần đã chạy vẫn tính
        tiền.
      </p>
      <div className="row-actions">
        <button ref={ref} type="button" className="btn btn-danger" onClick={onConfirm}>
          Huỷ job
        </button>
        <button type="button" className="btn btn-secondary" onClick={onCancel}>
          Để job chạy tiếp
        </button>
      </div>
    </div>
  );
}

function JobPanel({
  view,
  ctl,
  busy,
}: {
  readonly view: JobView;
  readonly ctl: TrainController;
  readonly busy: TrainState['busy'];
}) {
  const id = useId();
  const [confirm, setConfirm] = useState(false);
  const { job } = view;
  const done = isTerminal(job);
  const lastStep = [...view.loss].reverse()[0]?.step ?? null;
  const lastLoss = view.loss.at(-1)?.loss ?? null;
  const logRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const el = logRef.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, [view.lines.length]);
  useEffect(() => {
    if (done) setConfirm(false);
  }, [done]);
  const timeout = job.message === 'Job timeout' || /timeout/i.test(job.message ?? '');
  return (
    <section className="card train-card" aria-labelledby={`${id}-h`} data-testid="train-job">
      <div className="device-head">
        <h2 id={`${id}-h`}>
          Job <span className="mono">{job.id}</span>
        </h2>
        <p
          className="chip train-stage"
          role="status"
          data-testid="train-stage"
          data-stage={job.stage}
        >
          {STAGE_LABEL[job.stage]}
        </p>
      </div>
      {view.logError !== null ? (
        <ErrorBanner code={view.logError} testId="train-log-error" />
      ) : job.stage === 'ERROR' ? (
        <p className="hint hint-error" role="alert">
          {timeout
            ? 'Job dừng vì chạm thời gian tối đa. Tăng thời gian tối đa hoặc giảm số bước rồi tạo job lại.'
            : 'Job dừng vì lỗi trên máy của Hugging Face. Xem log bên dưới rồi tạo job lại.'}
        </p>
      ) : null}
      <dl className="facts">
        <div>
          <dt>Bước</dt>
          <dd data-testid="train-step">
            {lastStep !== null ? fmt(lastStep, 0) : '–'}
            {view.steps !== null ? ` / ${fmt(view.steps, 0)}` : ''}
          </dd>
        </div>
        <div>
          <dt>Loss gần nhất</dt>
          <dd data-testid="train-last-loss">{lastLoss !== null ? fmt(lastLoss, 3) : '–'}</dd>
        </div>
        <div>
          <dt>Loại máy</dt>
          <dd className="mono">{job.flavor}</dd>
        </div>
        <div>
          <dt>Repo model</dt>
          <dd className="mono">{job.outputRepo ?? '–'}</dd>
        </div>
      </dl>
      {view.steps !== null && lastStep !== null ? (
        <div className="meter">
          <progress
            max={view.steps}
            value={Math.min(lastStep, view.steps)}
            aria-label="Tiến độ train"
          />
        </div>
      ) : null}
      <LossChart points={view.loss} />
      <h3 className="form-title">Log</h3>
      <pre
        ref={logRef}
        className="train-log"
        role="log"
        aria-label="Log của job"
        tabIndex={0}
        data-testid="train-log"
      >
        {view.lines.length === 0
          ? view.following
            ? 'Đang chờ log từ Hugging Face…'
            : 'Chưa có log.'
          : view.lines.map((l) => l.text).join('\n')}
      </pre>
      {job.stage === 'COMPLETED' && job.outputRepo !== null ? (
        <p className="note" data-testid="train-done">
          Model ở <span className="mono">{job.outputRepo}</span>.{' '}
          <Link to="/chay">Chạy policy trên robot ảo</Link>
        </p>
      ) : null}
      {confirm && !done ? (
        <CancelConfirm
          job={job}
          onConfirm={() => {
            setConfirm(false);
            void ctl.cancel();
          }}
          onCancel={() => setConfirm(false)}
        />
      ) : (
        <div className="row-actions">
          <a className="btn btn-ghost" href={job.url} target="_blank" rel="noopener noreferrer">
            Xem trên Hugging Face
          </a>
          {!done ? (
            <button
              type="button"
              className="btn btn-danger-outline"
              disabled={busy === 'cancel'}
              onClick={() => setConfirm(true)}
            >
              {busy === 'cancel' ? 'Đang huỷ…' : 'Huỷ job'}
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}

function JobsTable({
  jobs,
  load,
  namespace,
  empty,
  current,
  ctl,
}: {
  readonly jobs: readonly TrainJob[] | null;
  readonly load: TrainState['jobsLoad'];
  readonly namespace: string;
  readonly empty: Screen['empty'];
  readonly current: string | null;
  readonly ctl: TrainController;
}) {
  const head = (
    <div className="section-head">
      <h2 id="train-jobs-h">Job train trong {namespace}</h2>
    </div>
  );
  // Đang đọc, đọc lỗi, chưa có job: mỗi trường hợp một câu, không để trống phần danh sách.
  if (jobs === null || jobs.length === 0) {
    return (
      <section
        className="section"
        aria-labelledby="train-jobs-h"
        aria-busy={load === 'loading'}
        data-testid="train-jobs-state"
        data-state={load === 'ready' ? 'empty' : load}
      >
        {head}
        {load === 'loading' ? (
          <p className="muted" role="status">
            Đang tải danh sách job từ Hugging Face…
          </p>
        ) : load === 'failed' ? (
          <div className="row-actions">
            <p className="hint hint-error">
              Chưa đọc được danh sách job. Xem lý do ở thông báo phía trên.
            </p>
            <button type="button" className="btn btn-secondary" onClick={() => void ctl.loadJobs()}>
              Tải lại danh sách job
            </button>
          </div>
        ) : (
          <div className="card">
            <h3>{empty.title}</h3>
            <p className="muted">{empty.body}</p>
            {empty.next ? <Link to={empty.next.path}>{empty.next.label}</Link> : null}
          </div>
        )}
      </section>
    );
  }
  return (
    <section className="section" aria-labelledby="train-jobs-h">
      {head}
      {load === 'failed' ? (
        <p className="hint hint-error">
          Danh sách có thể thiếu job tạo trước đây: chưa đọc được từ Hugging Face.
        </p>
      ) : null}
      <div className="table-wrap" tabIndex={0} role="region" aria-label="Job train">
        <table className="data" data-testid="train-jobs">
          <thead>
            <tr>
              <th scope="col">Job</th>
              <th scope="col">Pha</th>
              <th scope="col">Loại máy</th>
              <th scope="col">Repo model</th>
              <th scope="col">
                <span className="sr-only">Thao tác</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {jobs.map((j) => (
              <tr key={j.id} className={j.id === current ? 'is-selected' : undefined}>
                <th scope="row" className="mono">
                  {j.id}
                </th>
                <td>{STAGE_LABEL[j.stage]}</td>
                <td className="mono">{j.flavor}</td>
                <td className="mono cell-wrap">{j.outputRepo ?? '–'}</td>
                <td>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    aria-label={`Xem job ${j.id}`}
                    aria-pressed={j.id === current}
                    onClick={() => void ctl.select(j.id)}
                  >
                    Xem
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Signed({ session, screen }: { readonly session: HubSession; readonly screen: Screen }) {
  const ctl = useMemo(
    () =>
      // TRAIN_SCRIPTS null: vẫn dựng service với repo kịch bản giữ chỗ để đọc giá và job; nút tạo bị khoá.
      new TrainController(
        createTrainService({
          auth: hubStore().auth,
          scripts: TRAIN_SCRIPTS ?? {
            type: 'model',
            repo: 'unset/unset',
            revision: '0'.repeat(40),
          },
        }),
        { onError: (e) => hubStore().noteError(e) },
      ),
    // Một controller cho một phiên (đổi namespace thì dựng lại).
    [session.namespace, session.mode],
  );
  useEffect(() => {
    void ctl.load();
    return () => ctl.dispose();
  }, [ctl]);
  const state = useTrain(ctl);
  return (
    <>
      {state.error !== null ? (
        <CodedError error={state.error} onDismiss={() => ctl.clearError()} testId="train-error" />
      ) : null}
      <div className="train-grid">
        <div className="train-col">
          <SessionCard session={session} />
          <TrainForm ctl={ctl} state={state} session={session} />
        </div>
        {state.current !== null ? (
          <JobPanel view={state.current} ctl={ctl} busy={state.busy} />
        ) : (
          <section className="card train-card" aria-labelledby="train-nojob-h">
            <h2 id="train-nojob-h">Chưa chọn job</h2>
            <p className="muted">
              Tạo job ở bên cạnh, hoặc chọn một job trong danh sách để xem log và loss.
            </p>
          </section>
        )}
      </div>
      <JobsTable
        jobs={state.jobs}
        load={state.jobsLoad}
        namespace={session.namespace}
        empty={screen.empty}
        current={state.current?.job.id ?? null}
        ctl={ctl}
      />
    </>
  );
}

export function TrainScreen({
  screen,
  headingRef,
}: {
  readonly screen: Screen;
  readonly headingRef?: Ref<HTMLHeadingElement> | undefined;
}) {
  const hub = useHub();
  // Quay về từ trang chấp thuận OAuth: đổi mã rồi bỏ tham số khỏi URL (mã chỉ dùng một lần).
  useEffect(() => {
    const url = location.href;
    void hubStore()
      .completeOAuthIfCallback(url)
      .then((handled) => {
        if (handled) history.replaceState(null, '', location.pathname);
      });
  }, []);
  // Bản dùng thử: chỉ train dry-run, không đăng nhập Hugging Face.
  if (PLATFORM_TRIAL)
    return (
      <>
        <PageHead screen={screen} headingRef={headingRef} />
        <TrialTrain />
      </>
    );
  return (
    <>
      <PageHead screen={screen} headingRef={headingRef} />
      {hub.error !== null ? (
        <CodedError
          error={hub.error}
          onDismiss={() => hubStore().clearError()}
          testId="hub-error"
        />
      ) : null}
      {hub.session === null ? (
        <SignIn hub={hub} />
      ) : (
        <Signed session={hub.session} screen={screen} />
      )}
    </>
  );
}
