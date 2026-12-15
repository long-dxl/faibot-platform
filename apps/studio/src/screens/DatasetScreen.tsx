// SPDX-License-Identifier: Apache-2.0
// Màn Dataset (WP-308, PLAN 3.13): bảng Dung lượng liệt kê mọi dataset trên máy từ kho OPFS (C9 v0.2
// `DatasetStorage`, kể cả dataset của phiên trước) cùng nhật ký ghi của phiên; nút Khôi phục cho dataset chết giữa
// chừng (hỏi xác nhận, nêu episode sẽ bị loại), nút Dọn dữ liệu (hỏi xác nhận); xem lại episode; tải lên Hugging
// Face qua `HubClient` thật dưới phiên đăng nhập của tab (danh sách file lấy từ kho, không gồm `.faibotic/`).
import { useEffect, useId, useRef, useState, useSyncExternalStore, type Ref } from 'react';
import type { DatasetRecovery, DatasetSummary, HubSession } from '@faibotic/contracts';
import type { RecoveryPreview } from '../dataset/disk.ts';
import { recoveredText, recoveryDiffText, recoveryText } from '../dataset/recovery-text.ts';
import { Link } from '../app/router.tsx';
import { hubStore } from '../hub/hub-store.ts';
import type { Screen } from '../app/routes.ts';
import { NeedArm } from '../components/NeedArm.tsx';
import { PageHead } from '../components/PageHead.tsx';
import { fmt } from '../i18n/ui.vi.ts';
import { STORAGE_NOTE } from '../runtime/record.ts';
import { datasetBytes, type DatasetEntry, type RepoVisibility } from '../runtime/record-log.ts';
import { studio, useStudio } from '../runtime/use-studio.ts';
import { PLATFORM_TRIAL } from '../trial/flag.ts';
import { TrialUploadOff } from '../trial/TrialNotice.tsx';
import { formatBytes, freeBytes, PersistWarning, StorageWarning } from './storage.tsx';

function totalFrames(d: DatasetEntry): number {
  return d.episodes.reduce((s, e) => s + e.frames, 0);
}

/** Một dòng của bảng: dataset trên máy (kho OPFS) và/hoặc trong nhật ký ghi của phiên. */
export interface DatasetRow {
  readonly repoId: string;
  readonly log: DatasetEntry | null;
  readonly disk: DatasetSummary | null;
}

/** Gộp nhật ký phiên với danh sách trên máy, sắp theo `repoId`. */
export function datasetRows(
  log: readonly DatasetEntry[],
  disk: readonly DatasetSummary[] | null,
): DatasetRow[] {
  const ids = new Set([...log.map((d) => d.repoId), ...(disk ?? []).map((d) => d.repoId)]);
  return [...ids].sort().map((repoId) => ({
    repoId,
    log: log.find((d) => d.repoId === repoId) ?? null,
    disk: disk?.find((d) => d.repoId === repoId) ?? null,
  }));
}

function rowEpisodes(r: DatasetRow): number {
  return r.disk?.totalEpisodes ?? r.log?.episodes.length ?? 0;
}
function rowFrames(r: DatasetRow): number {
  return r.disk?.totalFrames ?? (r.log ? totalFrames(r.log) : 0);
}
function rowBytes(r: DatasetRow): number {
  return r.disk?.bytes ?? (r.log ? datasetBytes(r.log) : 0);
}

function statusLabel(r: DatasetRow, openRepo: string | null): string {
  if (r.repoId === openRepo) return 'Đang ghi';
  if (r.disk?.needsRecovery === true) return 'Cần khôi phục';
  const d = r.log;
  if (d === null) return 'Từ phiên trước';
  if (d.upload.state === 'done') return 'Đã tải lên';
  if (d.upload.state === 'uploading') return 'Đang tải lên';
  return d.finalized ? 'Đã chốt' : 'Chưa chốt';
}

/** Xác nhận khôi phục một dataset chết giữa chừng: đọc trước episode sẽ bị loại rồi mới cho bấm. */
function RecoverConfirm({
  repoId,
  onDone,
}: {
  readonly repoId: string;
  /** Kết quả khôi phục kèm bản xem trước người dùng đã xác nhận; `null` khi đóng hộp. */
  readonly onDone: (r: { r: DatasetRecovery; preview: RecoveryPreview } | null) => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [preview, setPreview] = useState<RecoveryPreview | null | 'loading'>('loading');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  // Số lần khôi phục lỗi: đưa focus về nút sau khi nút hết bị khoá (gọi focus() ngay lúc nút còn `disabled`
  // làm focus rơi ra body và Escape không đóng được hộp).
  const [failures, setFailures] = useState(0);
  useEffect(() => {
    let live = true;
    void studio()
      .previewRecovery(repoId)
      .then((p) => {
        if (live) setPreview(p);
      });
    return () => {
      live = false;
    };
  }, [repoId]);
  useEffect(() => {
    if (preview !== 'loading') ref.current?.focus();
  }, [preview, failures]);
  const recover = async (): Promise<void> => {
    if (preview === 'loading' || preview === null) return;
    setBusy(true);
    setFailed(false);
    const r = await studio().recoverDataset(repoId);
    setBusy(false);
    if (r !== null) onDone({ r, preview });
    else {
      setFailed(true);
      setFailures((n) => n + 1);
    }
  };
  const ready = preview !== 'loading' && preview !== null;
  return (
    <div
      className="prompt"
      role="alertdialog"
      aria-labelledby={`${id}-t`}
      aria-describedby={`${id}-d`}
      data-testid="recover-confirm"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.shiftKey) {
          e.stopPropagation();
          onDone(null);
        }
      }}
    >
      <h3 id={`${id}-t`}>
        Khôi phục <span className="mono">{repoId}</span>?
      </h3>
      <p id={`${id}-d`} data-testid="recover-preview">
        {preview === 'loading'
          ? 'Đang đọc dataset…'
          : preview === null
            ? 'Chưa đọc được dataset này. Xem lý do ở thông báo phía trên.'
            : preview.unknownLayout === true
              ? recoveryText(preview)
              : `Lần ghi trước dừng giữa chừng (tab bị đóng hoặc trình duyệt dừng). ${recoveryText(preview)}`}
      </p>
      {failed ? (
        <p className="hint hint-error" role="alert" data-testid="recover-failed">
          Chưa khôi phục được, Platform không xoá file nào. Xem lý do ở thông báo phía trên.
        </p>
      ) : null}
      <div className="row-actions">
        <button
          ref={ref}
          type="button"
          className="btn btn-primary"
          disabled={busy || !ready}
          onClick={() => void recover()}
        >
          {busy ? 'Đang khôi phục…' : 'Khôi phục'}
        </button>
        <button type="button" className="btn btn-secondary" onClick={() => onDone(null)}>
          Để sau
        </button>
      </div>
    </div>
  );
}

/** Xác nhận dọn một dataset khỏi máy. */
function ClearConfirm({
  d,
  onDone,
}: {
  readonly d: DatasetRow;
  readonly onDone: (cleared: boolean) => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  // Như hộp khôi phục: focus lại nút sau khi nút hết bị khoá.
  const [failures, setFailures] = useState(0);
  useEffect(() => ref.current?.focus(), [failures]);
  const uploaded = d.log?.upload.state === 'done';
  // Dọn lỗi thì giữ hộp xác nhận và nói lý do ngay trong hộp (lỗi có mã hiện ở banner trên cùng); chỉ đóng khi
  // đã dọn xong hoặc người dùng chọn Giữ lại.
  const clear = async (): Promise<void> => {
    setBusy(true);
    setFailed(false);
    const ok = await studio().clearDataset(d.repoId);
    setBusy(false);
    if (ok) onDone(true);
    else {
      setFailed(true);
      setFailures((n) => n + 1);
    }
  };
  return (
    <div
      className="prompt prompt-danger"
      role="alertdialog"
      aria-labelledby={`${id}-t`}
      aria-describedby={`${id}-d`}
      data-testid="clear-confirm"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.shiftKey) {
          e.stopPropagation();
          onDone(false);
        }
      }}
    >
      <h3 id={`${id}-t`}>
        Dọn <span className="mono">{d.repoId}</span> khỏi máy này?
      </h3>
      <p id={`${id}-d`}>
        {uploaded
          ? 'Dataset đã tải lên Hugging Face; bản trên máy sẽ bị xoá để lấy chỗ.'
          : 'Dataset này chưa tải lên Hugging Face. Dọn xong thì không lấy lại được.'}{' '}
        {`Giải phóng khoảng ${formatBytes(rowBytes(d))}.`}
      </p>
      {failed ? (
        <p className="hint hint-error" role="alert" data-testid="clear-failed">
          Chưa dọn được dataset này, dữ liệu trên máy vẫn còn nguyên. Xem lý do ở thông báo phía
          trên rồi thử lại.
        </p>
      ) : null}
      <div className="row-actions">
        <button
          ref={ref}
          type="button"
          className="btn btn-danger"
          disabled={busy}
          onClick={() => void clear()}
        >
          {busy ? 'Đang dọn…' : failed ? 'Thử dọn lại' : 'Dọn dữ liệu'}
        </button>
        <button type="button" className="btn btn-secondary" onClick={() => onDone(false)}>
          Giữ lại
        </button>
      </div>
    </div>
  );
}

function StorageTable({
  datasets,
  selected,
  onSelect,
  onCleared,
}: {
  readonly datasets: readonly DatasetRow[];
  readonly selected: string | null;
  readonly onSelect: (repoId: string) => void;
  /** Báo dataset vừa dọn xong, để màn vẫn báo "Đã dọn" khi không còn dataset nào (bảng không hiện nữa). */
  readonly onCleared: (repoId: string) => void;
}) {
  const storage = useStudio((s) => s.storage);
  const openRepo = useStudio((s) =>
    s.record !== null && s.record.phase !== 'closed' ? s.record.repoId : null,
  );
  const [confirm, setConfirm] = useState<string | null>(null);
  const [cleared, setCleared] = useState<string | null>(null);
  const [recovering, setRecovering] = useState<string | null>(null);
  const [recovered, setRecovered] = useState<{
    repoId: string;
    r: DatasetRecovery;
    preview: RecoveryPreview;
  } | null>(null);
  const diff = recovered ? recoveryDiffText(recovered.preview, recovered.r) : null;
  const used = datasets.reduce((s, d) => s + rowBytes(d), 0);
  const free = freeBytes(storage);
  const pct =
    storage && storage.quotaBytes > 0
      ? Math.min(100, (storage.usageBytes / storage.quotaBytes) * 100)
      : null;
  const target = confirm ? datasets.find((d) => d.repoId === confirm) : undefined;

  return (
    <section className="section" aria-labelledby="storage-h">
      <div className="section-head">
        <h2 id="storage-h">Dung lượng</h2>
        <p className="muted">{STORAGE_NOTE}</p>
      </div>
      <div className="card storage-card">
        <dl className="facts">
          <div>
            <dt>Dataset trên máy</dt>
            <dd data-testid="storage-used">{formatBytes(used)}</dd>
          </div>
          <div>
            <dt>Trình duyệt đang dùng</dt>
            <dd>{storage ? formatBytes(storage.usageBytes) : '–'}</dd>
          </div>
          <div>
            <dt>Còn trống</dt>
            <dd data-testid="storage-free">{free === null ? '–' : formatBytes(free)}</dd>
          </div>
          <div>
            <dt>Giữ khi trình duyệt dọn bộ nhớ</dt>
            <dd>{storage?.persisted ? 'Có' : 'Không chắc'}</dd>
          </div>
        </dl>
        {pct !== null ? (
          <div className="meter">
            <span id="storage-meter-label" className="sr-only">
              Phần hạn mức đã dùng
            </span>
            <progress
              aria-labelledby="storage-meter-label"
              max={100}
              value={pct}
              data-testid="storage-meter"
            >
              {fmt(pct)}%
            </progress>
            <span className="muted">{fmt(pct)}% hạn mức</span>
          </div>
        ) : null}
      </div>
      {cleared ? (
        <p className="note" role="status" data-testid="clear-done">
          Đã dọn <span className="mono">{cleared}</span> khỏi máy này.
        </p>
      ) : null}
      {recovered ? (
        <p className="note" role="status" data-testid="recover-done">
          <span className="mono">{recovered.repoId}</span>: {recoveredText(recovered.r)}
          {diff !== null ? (
            <span className="hint-warn" data-testid="recover-diff">
              {' '}
              {diff}
            </span>
          ) : null}
        </p>
      ) : null}
      {recovering ? (
        <RecoverConfirm
          repoId={recovering}
          onDone={(r) => {
            const id = recovering;
            setRecovering(null);
            if (r !== null) setRecovered({ repoId: id, ...r });
          }}
        />
      ) : null}
      {target ? (
        <ClearConfirm
          d={target}
          onDone={(ok) => {
            setConfirm(null);
            if (ok) {
              setCleared(target.repoId);
              onCleared(target.repoId);
            }
          }}
        />
      ) : null}
      <div className="table-wrap" tabIndex={0} role="region" aria-label="Dataset trên máy">
        <table className="data" data-testid="storage-table">
          <thead>
            <tr>
              <th scope="col">Dataset</th>
              <th scope="col" className="num">
                Episode
              </th>
              <th scope="col" className="num">
                Khung
              </th>
              <th scope="col" className="num">
                Dung lượng
              </th>
              <th scope="col">Trạng thái</th>
              <th scope="col">
                <span className="sr-only">Thao tác</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {datasets.map((d) => (
              <tr key={d.repoId} data-testid={`storage-row-${d.repoId}`}>
                <th scope="row" className="mono">
                  {d.repoId}
                </th>
                <td className="num" data-testid={`storage-episodes-${d.repoId}`}>
                  {rowEpisodes(d)}
                </td>
                <td className="num">{rowFrames(d)}</td>
                <td className="num">{formatBytes(rowBytes(d))}</td>
                <td data-testid={`storage-status-${d.repoId}`}>{statusLabel(d, openRepo)}</td>
                <td>
                  <div className="cell-actions">
                    <button
                      type="button"
                      className="btn btn-ghost"
                      aria-pressed={selected === d.repoId}
                      aria-label={`Xem lại ${d.repoId}`}
                      onClick={() => onSelect(d.repoId)}
                    >
                      Xem lại
                    </button>
                    {d.disk?.needsRecovery === true && d.repoId !== openRepo ? (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        aria-label={`Khôi phục ${d.repoId}`}
                        onClick={() => {
                          setRecovered(null);
                          setConfirm(null);
                          setRecovering(d.repoId);
                        }}
                      >
                        Khôi phục
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn btn-danger-outline"
                      aria-label={`Dọn dữ liệu ${d.repoId}`}
                      disabled={d.repoId === openRepo}
                      onClick={() => {
                        setCleared(null);
                        setRecovering(null);
                        setConfirm(d.repoId);
                      }}
                    >
                      Dọn dữ liệu
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** Phiên Hugging Face của tab (đăng nhập ở màn Train, dùng chung cả tab). */
function useHubSession(): HubSession | null {
  const s = hubStore();
  return useSyncExternalStore(s.subscribe, s.getSnapshot, s.getSnapshot).session;
}

/** Chế độ repo đọc lại sau khi tải lên. */
function visibilityText(v: RepoVisibility | null): string {
  if (v === 'private') return 'Repo đang ở chế độ riêng tư.';
  if (v === 'public') return 'Repo đang ở chế độ công khai: ai cũng xem và tải được dataset này.';
  return 'Chưa đọc được chế độ của repo; kiểm trên Hugging Face.';
}

/** Repo trên Hugging Face, mở ở tab mới. */
function hubDatasetUrl(repoId: string): string {
  return `https://huggingface.co/datasets/${repoId}`;
}

/**
 * Tải lên bằng `HubClient` thật. Mã upload (kéo theo `@huggingface/hub`) nạp lười lúc bấm, không vào phần tải
 * ban đầu (nhóm `hub-lib` của ngân sách bundle).
 */
async function upload(repoId: string): Promise<void> {
  const { hubUploader } = await import('../dataset/upload.ts');
  await studio().uploadDataset(repoId, hubUploader(hubStore().auth));
}

function UploadPanel({ d }: { readonly d: DatasetEntry }) {
  const id = useId();
  const session = useHubSession();
  const u = d.upload;
  const ns = d.repoId.split('/')[0] ?? '';
  const otherNs =
    session !== null && ns !== session.namespace && !session.orgs.some((o) => o.name === ns);
  return (
    <div className="card" aria-labelledby={`${id}-h`} role="group" data-testid="upload-panel">
      <h3 id={`${id}-h`}>Tải lên Hugging Face</h3>
      <p className="hint">
        Platform tạo repo riêng tư <span className="mono">{d.repoId}</span> nếu chưa có; repo đã có
        thì giữ chế độ hiện tại. Chỉ gửi file theo bố cục LeRobot v3.0. Tải dở thì bấm lại: file đã
        có trên Hugging Face không gửi lại.
      </p>
      {!d.finalized ? (
        <p className="hint" data-testid="upload-need-finalize">
          Chốt dataset ở <Link to="/ghi-du-lieu">màn Ghi dữ liệu</Link> trước khi tải lên.
        </p>
      ) : null}
      {session === null ? (
        <p className="hint" data-testid="upload-need-login">
          Đăng nhập Hugging Face ở <Link to="/train">màn Train</Link> rồi quay lại đây để tải lên.
        </p>
      ) : (
        <p className="muted" data-testid="upload-account">
          Tài khoản: <span className="mono">{session.namespace}</span>
        </p>
      )}
      {otherNs ? (
        <p className="hint hint-warn" data-testid="upload-other-ns">
          Dataset thuộc namespace <span className="mono">{ns}</span>, khác tài khoản đang đăng nhập;
          Hugging Face có thể từ chối. Đăng nhập bằng token của tổ chức{' '}
          <span className="mono">{ns}</span> nếu cần.
        </p>
      ) : null}
      {u.state === 'uploading' ? (
        <div className="meter" data-testid="upload-progress">
          <span id={`${id}-p`} className="sr-only">
            Tiến độ tải lên
          </span>
          <progress aria-labelledby={`${id}-p`} max={100} value={u.pct}>
            {u.pct}%
          </progress>
          <span className="muted">{u.pct}%</span>
        </div>
      ) : null}
      {u.state === 'error' ? (
        <p className="hint hint-error" role="alert" data-testid="upload-failed">
          Chưa tải lên xong. Xem lý do ở thông báo phía trên rồi bấm Thử tải lại; dữ liệu trên máy
          vẫn còn nguyên.
        </p>
      ) : null}
      <p
        role="status"
        className={u.state === 'done' ? 'level-ok' : 'sr-only'}
        data-testid="upload-status"
      >
        {u.state === 'done' ? (
          <>
            Đã tải lên{' '}
            <a href={hubDatasetUrl(d.repoId)} target="_blank" rel="noreferrer noopener">
              {d.repoId}
            </a>
            , {d.files.length} file.
          </>
        ) : u.state === 'uploading' ? (
          `Đang tải lên ${u.pct}%`
        ) : (
          ''
        )}
      </p>
      {u.state === 'done' ? (
        <p
          className={u.visibility === 'public' ? 'hint hint-warn' : 'muted'}
          data-testid="upload-visibility"
          data-visibility={u.visibility ?? 'unknown'}
        >
          {visibilityText(u.visibility ?? null)}
        </p>
      ) : null}
      <div className="row-actions">
        <button
          type="button"
          className="btn btn-primary"
          disabled={
            !d.finalized || session === null || u.state === 'uploading' || u.state === 'done'
          }
          onClick={() => void upload(d.repoId)}
        >
          {u.state === 'done'
            ? 'Đã tải lên'
            : u.state === 'error'
              ? 'Thử tải lại'
              : 'Tải lên Hugging Face'}
        </button>
      </div>
    </div>
  );
}

function Review({ d }: { readonly d: DatasetEntry }) {
  const [ep, setEp] = useState<number | null>(d.episodes[0]?.index ?? null);
  const id = useId();
  const chosen = d.episodes.find((e) => e.index === ep) ?? null;
  return (
    <section className="section" aria-labelledby={`${id}-h`} data-testid="dataset-review">
      <div className="section-head">
        <h2 id={`${id}-h`}>
          Xem lại <span className="mono">{d.repoId}</span>
        </h2>
        <p className="muted">
          {d.episodes.length} episode · {totalFrames(d)} khung · {d.fps} fps ·{' '}
          {d.cameras.length > 0
            ? `camera ${d.cameras.map((c) => c.name).join(', ')}`
            : 'không có camera'}
        </p>
      </div>
      <div className="review-grid">
        <div>
          {d.episodes.length === 0 ? (
            <p className="hint">Dataset này chưa có episode nào.</p>
          ) : (
            <div className="table-wrap" tabIndex={0} role="region" aria-label="Episode đã lưu">
              <table className="data" data-testid="dataset-episodes">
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
                    <th scope="col">
                      <span className="sr-only">Chọn</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {d.episodes.map((e) => (
                    <tr key={e.index} className={e.index === ep ? 'is-selected' : undefined}>
                      <th scope="row" className="num">
                        {e.index}
                      </th>
                      <td className="cell-wrap">{e.task}</td>
                      <td className="num">{e.frames}</td>
                      <td className="num">{fmt(e.frames / d.fps)} s</td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-ghost"
                          aria-pressed={e.index === ep}
                          aria-label={`Xem episode ${e.index}`}
                          onClick={() => setEp(e.index)}
                        >
                          Xem
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {chosen ? (
            <div className="card review-episode" data-testid="review-episode" aria-live="polite">
              <h3>Episode {chosen.index}</h3>
              <dl className="facts">
                <div>
                  <dt>Task</dt>
                  <dd>{chosen.task}</dd>
                </div>
                <div>
                  <dt>Số khung</dt>
                  <dd>{chosen.frames}</dd>
                </div>
                <div>
                  <dt>Thời lượng</dt>
                  <dd>{fmt(chosen.frames / d.fps)} s</dd>
                </div>
              </dl>
              <p className="hint">
                Bản thử chưa phát lại video và đồ thị khớp; phần này có khi bộ ghi video hoàn thiện.
              </p>
            </div>
          ) : null}
        </div>
        {PLATFORM_TRIAL ? <TrialUploadOff /> : <UploadPanel d={d} />}
      </div>
      {d.files.length > 0 ? (
        <details className="files">
          <summary>{d.files.length} file theo bố cục LeRobot v3.0</summary>
          <ul className="mono">
            {d.files.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

/** Dataset của phiên trước (chỉ có trên máy): tóm tắt từ kho, chưa có danh sách episode ở bản này. */
function DiskOnly({ d }: { readonly d: DatasetSummary }) {
  const id = useId();
  return (
    <section className="section" aria-labelledby={`${id}-h`} data-testid="dataset-review">
      <div className="section-head">
        <h2 id={`${id}-h`}>
          Xem lại <span className="mono">{d.repoId}</span>
        </h2>
        <p className="muted">
          {d.totalEpisodes} episode · {d.totalFrames} khung · {d.fps} fps · {formatBytes(d.bytes)}
        </p>
      </div>
      <p className="hint">
        Dataset ghi ở phiên trước. Bản này chưa đọc lại danh sách episode và chưa tải lên được
        dataset của phiên trước.
        {d.needsRecovery ? ' Lần ghi trước dừng giữa chừng: bấm Khôi phục ở bảng trên trước.' : ''}
      </p>
    </section>
  );
}

export function DatasetScreen({
  screen,
  headingRef,
}: {
  readonly screen: Screen;
  readonly headingRef?: Ref<HTMLHeadingElement> | undefined;
}) {
  const log = useStudio((s) => s.recordLog.datasets);
  const disk = useStudio((s) => s.disk);
  const storage = useStudio((s) => s.storage);
  const persist = useStudio((s) => s.persist);
  const [selected, setSelected] = useState<string | null>(null);
  const [lastCleared, setLastCleared] = useState<string | null>(null);
  // Lần đọc kho đầu của màn: chưa đọc xong thì báo đang đọc thay cho trạng thái rỗng (kho có thể có dataset của
  // phiên trước). Đọc lỗi thì lỗi có mã hiện ở banner, màn về trạng thái rỗng.
  const [reading, setReading] = useState(true);

  useEffect(() => {
    let live = true;
    void studio().refreshStorage();
    void studio()
      .refreshDisk()
      .finally(() => {
        if (live) setReading(false);
      });
    return () => {
      live = false;
    };
  }, []);

  const rows = datasetRows(log, disk);
  if (rows.length === 0 && reading) {
    return (
      <>
        <PageHead screen={screen} headingRef={headingRef} />
        <section className="empty" aria-labelledby="dataset-loading-h" aria-busy="true">
          <h2 id="dataset-loading-h">Đang đọc dataset trên máy…</h2>
          <p role="status" data-testid="dataset-loading">
            Platform đang liệt kê dataset trong bộ nhớ của trình duyệt, kể cả dataset ghi ở phiên
            trước.
          </p>
        </section>
      </>
    );
  }
  if (rows.length === 0) {
    return (
      <>
        <PageHead screen={screen} headingRef={headingRef} />
        <StorageWarning storage={storage} />
        <PersistWarning persist={persist} />
        {lastCleared !== null ? (
          <p className="note" role="status" data-testid="clear-done">
            Đã dọn <span className="mono">{lastCleared}</span> khỏi máy này.
          </p>
        ) : null}
        <NeedArm screen={screen} />
      </>
    );
  }
  const current = rows.find((d) => d.repoId === selected) ?? rows[0]!;

  return (
    <>
      <PageHead screen={screen} headingRef={headingRef} />
      <StorageWarning storage={storage} />
      <PersistWarning persist={persist} />
      <StorageTable
        datasets={rows}
        selected={current.repoId}
        onSelect={setSelected}
        onCleared={setLastCleared}
      />
      {current.log !== null ? (
        <Review key={current.repoId} d={current.log} />
      ) : current.disk !== null ? (
        <DiskOnly key={current.repoId} d={current.disk} />
      ) : null}
    </>
  );
}
