// SPDX-License-Identifier: Apache-2.0
// `HubClient` (C10): upload làm lại được và tải file (kể cả repo riêng tư).
//
// Upload làm lại được (T3.8):
// 1. Tạo repo nếu chưa có (409 = đã có).
// 2. Hỏi Hub các file đã có (`paths-info`); file trùng nội dung (sha256 của LFS/xet, hoặc mã blob git)
//    thì bỏ qua. Gọi lại `upload` với cùng danh sách sau khi mất mạng thì chỉ gửi phần chưa có.
// 3. Chia thành nhiều commit nhỏ; commit xong là phần đó an toàn trên Hub.
// 4. Lỗi làm lại được (mất mạng, 5xx, 429): chờ lùi dần rồi thử lại, hỏi lại `paths-info` trước khi
//    thử để không gửi lại phần đã commit (trường hợp commit đã vào nhưng mất phản hồi).
// Không xoá gì trên Hub; file local không bị đụng tới.
import { HUB_URL, assertHubUrl, type FetchFn } from './auth.ts';
import { libraryCommitter, type Committer } from './committer.ts';
import { gitBlobOid, sha256Hex } from './crypto.ts';
import { HubError, errorFromStatus, toHubError } from './errors.ts';
import type {
  HubAuth,
  HubClient,
  HubRepo,
  HubToken,
  UploadFile,
  UploadPhase,
  UploadRequest,
  UploadResult,
} from './contracts.ts';

/** Tham số dựng `HubClient`. */
export interface HubClientOptions {
  readonly auth: HubAuth;
  readonly hubUrl?: string;
  /** `fetch` không gắn token; mặc định `fetch` toàn cục. */
  readonly fetch?: FetchFn;
  /** Cách gửi commit; mặc định dùng `@huggingface/hub` (tải lười). */
  readonly committer?: Committer;
  readonly maxFilesPerCommit?: number;
  readonly maxBytesPerCommit?: number;
  /** Số lần thử lại tối đa cho cả lần upload. */
  readonly maxRetries?: number;
  /** Thời gian chờ trước lần thử lại thứ `attempt` (bắt đầu từ 1), ms. */
  readonly backoffMs?: (attempt: number) => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Một file trên Hub theo `paths-info`. */
interface RemoteFile {
  readonly size: number;
  readonly oid: string | null;
  readonly lfsOid: string | null;
}

const PATHS_INFO_BATCH = 100;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new HubError('hub.aborted', 'đã huỷ'));
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(new HubError('hub.aborted', 'đã huỷ'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function repoApi(hubUrl: string, repo: HubRepo): string {
  return `${hubUrl}/api/${repo.type}s/${repo.name}`;
}

function resolveUrl(hubUrl: string, repo: HubRepo, path: string, revision: string): string {
  const prefix = repo.type === 'model' ? '' : `${repo.type}s/`;
  const p = path.split('/').map(encodeURIComponent).join('/');
  return `${hubUrl}/${prefix}${repo.name}/resolve/${encodeURIComponent(revision)}/${p}`;
}

/** Dựng `HubClient` dùng token của `auth`. */
export function createHubClient(options: HubClientOptions): HubClient {
  const hubUrl = (options.hubUrl ?? HUB_URL).replace(/\/+$/, '');
  assertHubUrl(hubUrl, 'hubUrl');
  const auth = options.auth;
  const rawFetch: FetchFn = options.fetch ?? ((url, init) => fetch(url, init));
  const committer = options.committer ?? libraryCommitter({ hubUrl, fetch: rawFetch });
  const maxFiles = options.maxFilesPerCommit ?? 50;
  const maxBytes = options.maxBytesPerCommit ?? 512 * 1024 * 1024;
  const maxRetries = options.maxRetries ?? 5;
  const backoff = options.backoffMs ?? ((n: number) => Math.min(30_000, 1000 * 2 ** (n - 1)));
  const sleep = options.sleep ?? defaultSleep;

  function token(): HubToken {
    const t = auth.accessToken();
    if (t === null) throw new HubError('hub.not_signed_in', 'chưa đăng nhập hoặc token đã hết hạn');
    return t;
  }

  async function call(
    url: string,
    init: RequestInit,
    what: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    token();
    try {
      return await auth.fetch(url, signal === undefined ? init : { ...init, signal });
    } catch (e) {
      throw toHubError(e, what, signal);
    }
  }

  async function ensureRepo(
    repo: HubRepo,
    isPrivate: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const [ns, name] = splitName(repo.name);
    const session = auth.session();
    const body: Record<string, unknown> = { type: repo.type, name, private: isPrivate };
    if (session !== null && ns !== session.username) body['organization'] = ns;
    const res = await call(
      `${hubUrl}/api/repos/create`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      'tạo repo',
      signal,
    );
    if (res.ok || res.status === 409) return;
    throw errorFromStatus(res.status, 'tạo repo');
  }

  async function remoteFiles(
    repo: HubRepo,
    paths: readonly string[],
    signal?: AbortSignal,
  ): Promise<Map<string, RemoteFile>> {
    const out = new Map<string, RemoteFile>();
    for (let i = 0; i < paths.length; i += PATHS_INFO_BATCH) {
      const batch = paths.slice(i, i + PATHS_INFO_BATCH);
      const res = await call(
        `${repoApi(hubUrl, repo)}/paths-info/main`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ paths: batch, expand: false }),
        },
        'paths-info',
        signal,
      );
      if (res.status === 404) return out; // repo trống, chưa có nhánh main
      if (!res.ok) throw errorFromStatus(res.status, 'paths-info');
      const list = (await res.json()) as unknown;
      if (!Array.isArray(list)) continue;
      for (const item of list as unknown[]) {
        if (typeof item !== 'object' || item === null) continue;
        const it = item as {
          type?: unknown;
          path?: unknown;
          size?: unknown;
          oid?: unknown;
          lfs?: unknown;
        };
        if (it.type !== 'file' || typeof it.path !== 'string' || typeof it.size !== 'number')
          continue;
        const lfs = it.lfs as { oid?: unknown } | undefined;
        out.set(it.path, {
          size: it.size,
          oid: typeof it.oid === 'string' ? it.oid : null,
          lfsOid: lfs !== undefined && typeof lfs.oid === 'string' ? lfs.oid : null,
        });
      }
    }
    return out;
  }

  async function alreadyThere(file: UploadFile, remote: RemoteFile | undefined): Promise<boolean> {
    if (remote === undefined || remote.size !== file.content.size) return false;
    const data = await file.content.arrayBuffer();
    if (remote.lfsOid !== null) return (await sha256Hex(data)) === remote.lfsOid;
    if (remote.oid !== null) return (await gitBlobOid(data)) === remote.oid;
    return false;
  }

  async function pending(
    repo: HubRepo,
    files: readonly UploadFile[],
    signal?: AbortSignal,
  ): Promise<UploadFile[]> {
    const remote = await remoteFiles(
      repo,
      files.map((f) => f.path),
      signal,
    );
    const out: UploadFile[] = [];
    for (const f of files) if (!(await alreadyThere(f, remote.get(f.path)))) out.push(f);
    return out;
  }

  function groups(files: readonly UploadFile[]): UploadFile[][] {
    const out: UploadFile[][] = [];
    let cur: UploadFile[] = [];
    let bytes = 0;
    for (const f of files) {
      if (cur.length > 0 && (cur.length >= maxFiles || bytes + f.content.size > maxBytes)) {
        out.push(cur);
        cur = [];
        bytes = 0;
      }
      cur.push(f);
      bytes += f.content.size;
    }
    if (cur.length > 0) out.push(cur);
    return out;
  }

  return {
    async upload(req: UploadRequest): Promise<UploadResult> {
      const { repo, signal } = req;
      checkPaths(req.files);
      let retries = 0;
      let filesDone = 0;
      let bytesDone = 0;
      let filesTotal = 0;
      let bytesTotal = 0;
      const emit = (phase: UploadPhase): void =>
        req.onProgress?.({ phase, filesDone, filesTotal, bytesDone, bytesTotal, retries });

      /** Chạy `fn`; lỗi làm lại được thì chờ rồi chạy lại, tối đa `maxRetries` lần cho cả lần upload. */
      async function withRetry<T>(what: string, fn: () => Promise<T>): Promise<T> {
        for (;;) {
          try {
            return await fn();
          } catch (e) {
            const err = toHubError(e, what, signal);
            if (!err.retryable || retries >= maxRetries) throw err;
            retries += 1;
            emit('retrying');
            await sleep(backoff(retries), signal);
          }
        }
      }

      emit('checking');
      await withRetry('tạo repo', () => ensureRepo(repo, req.createPrivate ?? true, signal));
      const todo = await withRetry('paths-info', () => pending(repo, req.files, signal));
      const skippedFiles = req.files.length - todo.length;
      filesTotal = todo.length;
      bytesTotal = todo.reduce((s, f) => s + f.content.size, 0);
      const commits: string[] = [];
      let uploadedFiles = 0;

      for (const group of groups(todo)) {
        let left = group;
        let first = true;
        const oid = await withRetry('commit', async () => {
          if (!first) {
            // Lần trước có thể đã vào Hub mà mất phản hồi: hỏi lại, chỉ gửi phần còn thiếu.
            emit('checking');
            left = await pending(repo, group, signal);
            if (left.length === 0) return null;
          }
          first = false;
          let groupBytes = 0;
          const base = bytesDone;
          emit('uploading');
          const id = await committer.commit({
            repo,
            files: left,
            title: req.commitMessage,
            accessToken: token(),
            ...(signal === undefined ? {} : { signal }),
            onBytes: (n) => {
              groupBytes = n;
              bytesDone = base + n;
              emit('uploading');
            },
          });
          bytesDone = base + groupBytes;
          return id;
        });
        filesDone += group.length;
        bytesDone = todo.slice(0, filesDone).reduce((s, f) => s + f.content.size, 0);
        uploadedFiles += group.length;
        if (oid !== null) commits.push(oid);
        emit('committing');
      }
      emit('done');
      return { commits, uploadedFiles, skippedFiles, retries };
    },

    async download(
      repo: HubRepo,
      path: string,
      revision = 'main',
      signal?: AbortSignal,
    ): Promise<Blob> {
      const res = await call(
        resolveUrl(hubUrl, repo, path, revision),
        { method: 'GET' },
        'tải file',
        signal,
      );
      if (!res.ok) throw errorFromStatus(res.status, `tải ${path}`);
      try {
        return await res.blob();
      } catch (e) {
        throw toHubError(e, `tải ${path}`, signal);
      }
    },
  };
}

function splitName(name: string): [string, string] {
  const i = name.indexOf('/');
  if (i <= 0 || i === name.length - 1 || name.indexOf('/', i + 1) !== -1) {
    throw new HubError('hub.invalid_argument', `tên repo phải dạng <namespace>/<tên>: ${name}`);
  }
  return [name.slice(0, i), name.slice(i + 1)];
}

function checkPaths(files: readonly UploadFile[]): void {
  const seen = new Set<string>();
  for (const f of files) {
    if (
      f.path === '' ||
      f.path.startsWith('/') ||
      f.path.split('/').some((s) => s === '..' || s === '')
    ) {
      throw new HubError('hub.invalid_argument', `đường dẫn file không hợp lệ: ${f.path}`);
    }
    if (seen.has(f.path)) throw new HubError('hub.invalid_argument', `trùng đường dẫn: ${f.path}`);
    seen.add(f.path);
  }
}
