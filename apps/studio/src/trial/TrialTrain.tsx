// SPDX-License-Identifier: Apache-2.0
// Màn Train của bản dùng thử: train dry-run. Đọc dataset đã chốt trong OPFS, kiểm tham số bằng đúng hàm của
// `TrainService` (`checkSpec`) rồi dựng đúng thân yêu cầu tạo job HF Jobs (`buildTrainJobBody`), nhưng KHÔNG gửi:
// không đăng nhập, không có job, không tính tiền, không có model nào được train.
import { TRAIN_MAX_TIMEOUT_SECONDS, type TrainSpec } from '@faibotic/contracts';
import { buildTrainJobBody, checkSpec, type TrainJobBody } from '@faibotic/train';
import { useId, useState, type FormEvent } from 'react';
import { Link } from '../app/router.tsx';
import { useStudio } from '../runtime/use-studio.ts';
import { readDatasetInfo, type DatasetInfoSummary } from './opfs-info.ts';

/** Loại máy HF Jobs cho ô chọn (tên theo `GET /api/jobs/hardware`); dry-run không hỏi giá. */
const FLAVORS = ['cpu-basic', 't4-small', 'a10g-small'] as const;

/** Repo kịch bản giữ chỗ: bản dùng thử không ghim repo kịch bản nào. */
const NO_SCRIPTS = {
  type: 'model',
  repo: 'faibotic/train-job',
  revision: '0'.repeat(40),
} as const;

/** Namespace giữ chỗ của repo model nhận kết quả (không có tài khoản). */
const TRIAL_NS = 'ban-dung-thu';

interface Result {
  readonly info: DatasetInfoSummary;
  readonly spec: TrainSpec;
  readonly body: TrainJobBody;
}

function intIn(v: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(v.trim())) return null;
  const n = Number(v);
  return n >= min && n <= max ? n : null;
}

/** Thân yêu cầu để hiển thị: bỏ lệnh khởi động dài, che secret. */
function shown(body: TrainJobBody): string {
  const { command: _command, secrets: _secrets, ...rest } = body;
  return JSON.stringify(
    { ...rest, secrets: { HF_TOKEN: '(bản dùng thử không có token)' } },
    null,
    2,
  );
}

export function TrialTrain() {
  const id = useId();
  const local = useStudio((s) => s.recordLog.datasets);
  const ready = local.filter((d) => d.finalized).map((d) => d.repoId);
  const [dataset, setDataset] = useState('');
  const [steps, setSteps] = useState('5000');
  const [batch, setBatch] = useState('8');
  const [flavor, setFlavor] = useState<string>('t4-small');
  const [minutes, setMinutes] = useState('40');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState<string | null>(null);
  const chosen = dataset !== '' && ready.includes(dataset) ? dataset : (ready[0] ?? '');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setResult(null);
    setError(null);
    const s = intIn(steps, 1, 10_000_000);
    const b = intIn(batch, 1, 1024);
    const m = intIn(minutes, 1, TRAIN_MAX_TIMEOUT_SECONDS / 60);
    if (chosen === '') return setError('Chưa có dataset đã chốt.');
    if (s === null || b === null || m === null)
      return setError(
        `Số bước 1–10.000.000, batch 1–1024, thời gian 1–${TRAIN_MAX_TIMEOUT_SECONDS / 60} phút.`,
      );
    setBusy(true);
    try {
      const info = await readDatasetInfo(chosen);
      if (info === null) {
        setError(`Không đọc được meta/info.json của ${chosen} trong bộ nhớ trình duyệt.`);
        return;
      }
      const name = chosen.split('/')[1] ?? 'dataset';
      const spec: TrainSpec = {
        policy: 'act',
        dataset: chosen,
        outputRepo: `${TRIAL_NS}/act-${name}`,
        steps: s,
        batchSize: b,
        flavor,
        timeoutSeconds: m * 60,
      };
      checkSpec(spec);
      const body = buildTrainJobBody({ spec, scripts: NO_SCRIPTS, token: '' });
      setResult({ info, spec, body });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Tham số không hợp lệ.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="train-grid">
      <form
        className="card train-card"
        aria-labelledby={`${id}-h`}
        onSubmit={(e) => void submit(e)}
        noValidate
      >
        <h2 id={`${id}-h`}>Train dry-run</h2>
        <p className="note" data-testid="train-dry-run-note">
          Dry-run: Platform kiểm dataset và tham số rồi dựng đúng yêu cầu job sẽ gửi lên Hugging
          Face Jobs, nhưng không gửi. Không có job, không tính tiền, không có model nào được train.
        </p>
        {ready.length === 0 ? (
          <p className="hint" data-testid="train-need-dataset">
            Chưa có dataset đã chốt. Ghi và chốt một dataset ở{' '}
            <Link to="/ghi-du-lieu">màn Ghi dữ liệu</Link>.
          </p>
        ) : null}
        <div className="train-fields">
          <div className="form-row">
            <label htmlFor={`${id}-ds`}>Dataset trên máy</label>
            <select
              id={`${id}-ds`}
              className="input mono"
              value={chosen}
              onChange={(e) => setDataset(e.target.value)}
              disabled={ready.length === 0}
            >
              {ready.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </div>
          <div className="form-row">
            <label htmlFor={`${id}-steps`}>Số bước</label>
            <input
              id={`${id}-steps`}
              className="input mono"
              inputMode="numeric"
              value={steps}
              onChange={(e) => setSteps(e.target.value)}
            />
          </div>
          <div className="form-row">
            <label htmlFor={`${id}-batch`}>Batch size</label>
            <input
              id={`${id}-batch`}
              className="input mono"
              inputMode="numeric"
              value={batch}
              onChange={(e) => setBatch(e.target.value)}
            />
          </div>
          <div className="form-row">
            <label htmlFor={`${id}-flavor`}>Loại máy</label>
            <select
              id={`${id}-flavor`}
              className="input mono"
              value={flavor}
              onChange={(e) => setFlavor(e.target.value)}
            >
              {FLAVORS.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
          </div>
          <div className="form-row">
            <label htmlFor={`${id}-min`}>Thời gian tối đa (phút)</label>
            <input
              id={`${id}-min`}
              className="input mono"
              inputMode="numeric"
              value={minutes}
              onChange={(e) => setMinutes(e.target.value)}
            />
          </div>
        </div>
        {error !== null ? (
          <p className="hint hint-error" role="alert" data-testid="train-dry-run-error">
            {error}
          </p>
        ) : null}
        <div className="row-actions">
          <button type="submit" className="btn btn-primary" disabled={busy || ready.length === 0}>
            {busy ? 'Đang kiểm…' : 'Chạy dry-run'}
          </button>
        </div>
      </form>
      <section
        className="card train-card"
        aria-labelledby={`${id}-r`}
        data-testid="train-dry-run-result"
        data-state={result === null ? 'empty' : 'ok'}
      >
        <h2 id={`${id}-r`}>Kết quả dry-run</h2>
        {result === null ? (
          <p className="muted">Chạy dry-run để xem job sẽ gửi đi.</p>
        ) : (
          <>
            <p className="level-ok" role="status">
              Dry-run đạt: dataset và tham số hợp lệ. Job không được gửi.
            </p>
            <dl className="facts">
              <div>
                <dt>Dataset</dt>
                <dd className="mono">{result.spec.dataset}</dd>
              </div>
              <div>
                <dt>Robot</dt>
                <dd className="mono">{result.info.robotType}</dd>
              </div>
              <div>
                <dt>Episode, khung</dt>
                <dd>
                  {result.info.episodes} episode, {result.info.frames} khung, {result.info.fps} fps
                </dd>
              </div>
              <div>
                <dt>Policy</dt>
                <dd className="mono">ACT, {result.spec.steps} bước</dd>
              </div>
              <div>
                <dt>Máy</dt>
                <dd className="mono">{result.spec.flavor}</dd>
              </div>
            </dl>
            <details>
              <summary>Yêu cầu job sẽ gửi (không gửi trong bản dùng thử)</summary>
              <pre className="mono trial-pre" data-testid="train-dry-run-body" tabIndex={0}>
                {shown(result.body)}
              </pre>
            </details>
          </>
        )}
      </section>
    </div>
  );
}
