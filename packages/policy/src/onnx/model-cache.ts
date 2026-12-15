// SPDX-License-Identifier: Apache-2.0
// Model ACT trong Cache Storage theo commit (WP-503, PLAN mục 3.10). `model.onnx` ~137,5 MB nên không nằm
// trong bundle. Hai nửa, chung một cách đặt khoá:
// - Main: `downloadModelToCache` tải bằng `fetch` của `HubAuth` (token không rời main), ghi luồng thẳng vào
//   cache (không giữ cả model trong heap), báo tiến độ cho UI, giữ một model, xoá bản cũ.
// - policy.worker: `cachedModelSource` chỉ đọc cache; không có thì `policy.load_failed`
//   (`reason: not_cached`). Worker không gọi mạng tới Hub.
// Cache Storage dùng chung theo origin nên main ghi thì worker đọc được, không byte nào qua `postMessage`.
// Revision phải là mã commit 40 ký tự: nhánh (`main`) đổi nội dung theo thời gian nên không làm khoá cache.
import type { PolicySpec } from '../contracts.ts';
import { PolicyError, isAborted } from '../errors.ts';
import { parsePolicySpec } from '../spec.ts';
import type { OnnxPolicySource } from './onnx-policy.ts';

/** Tiền tố tên cache; mọi cache có tiền tố này ngoài bản đang dùng sẽ bị xoá. */
export const POLICY_CACHE_PREFIX = 'faibotic-policy:';
/** Tên file do `tools/export-onnx` ghi. */
export const MODEL_FILE = 'model.onnx';
export const SPEC_FILE = 'model.policy.json';
/**
 * Trần byte của `model.onnx` (ngưỡng tạm: ACT của SO-101 là 137,5 MB). Kiểm trước khi tải (theo
 * `content-length`) và trong lúc tải (đếm byte), để máy chủ báo sai độ dài hay file lạ không lấp đầy bộ nhớ
 * trình duyệt. Chưa kiểm sha256 nội dung: xem README của gói.
 */
export const MAX_MODEL_BYTES = 200 * 1024 * 1024;
/** Khoá trong cache không phụ thuộc máy chủ Hub, để worker mở được mà không biết URL. */
const CACHE_KEY_BASE = 'https://cache.faibotic.invalid/';

/** Phần `Cache` cần dùng. */
export interface CacheLike {
  match(request: string): Promise<Response | undefined>;
  put(request: string, response: Response): Promise<void>;
}

/** Phần `CacheStorage` (`self.caches`) cần dùng. */
export interface CacheStorageLike {
  open(name: string): Promise<CacheLike>;
  keys(): Promise<string[]>;
  delete(name: string): Promise<boolean>;
}

/** Tiến độ tải `model.onnx`; `total` là `null` khi máy chủ không báo độ dài. */
export interface ModelProgress {
  readonly file: string;
  readonly loaded: number;
  readonly total: number | null;
  readonly fromCache: boolean;
}

/** Model nào trong cache. */
export interface ModelRef {
  /** `<namespace>/<tên>` của repo model. */
  readonly repo: string;
  /** Mã commit 40 ký tự hex. */
  readonly revision: string;
  readonly caches: CacheStorageLike;
}

/** Phần `RequestInit` mà việc tải dùng: GET file, POST `paths-info`. */
export interface HubFetchInit {
  readonly signal?: AbortSignal;
  readonly method?: 'GET' | 'POST';
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** Số byte và mã LFS của một file theo commit, đọc từ `paths-info` của Hub. */
export interface HubFileInfo {
  readonly size: number;
  /** sha256 nội dung (mã LFS); `null` khi file không nằm trong LFS. Lưu để kiểm băm sau này, chưa kiểm. */
  readonly lfsOid: string | null;
}

export interface DownloadModelOptions extends ModelRef {
  /** `fetch` của `HubAuth` (gắn token ngay chỗ gửi, C10); repo công khai cũng đi đường này. */
  readonly fetch: (url: string, init: HubFetchInit) => Promise<Response>;
  readonly hubUrl?: string;
  readonly onProgress?: (p: ModelProgress) => void;
  readonly signal?: AbortSignal;
  /** Trần byte của `model.onnx`; mặc định `MAX_MODEL_BYTES`. */
  readonly maxModelBytes?: number;
}

export interface DownloadModelResult {
  readonly spec: PolicySpec;
  /** Số byte của `model.onnx`; `null` khi đọc từ cache cũ không ghi độ dài. */
  readonly modelBytes: number | null;
  readonly fromCache: boolean;
}

const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/;
const BYTES_HEADER = 'x-faibotic-bytes';
const LFS_OID_HEADER = 'x-faibotic-lfs-oid';
const OID_RE = /^[0-9a-f]{64}$/;

/** URL `paths-info` của Hub (POST, thân JSON `{ paths }`; GET trả 404). */
export function hubPathsInfoUrl(hubUrl: string, repo: string, revision: string): string {
  return `${hubUrl}/api/models/${repo}/paths-info/${revision}`;
}

/** Đọc `size` và `lfs.oid` của `file` trong trả lời `paths-info`; sai dạng thì `null`. */
export function parsePathsInfo(raw: unknown, file: string): HubFileInfo | null {
  if (!Array.isArray(raw)) return null;
  for (const e of raw as unknown[]) {
    if (typeof e !== 'object' || e === null) continue;
    const o = e as { path?: unknown; type?: unknown; size?: unknown; lfs?: unknown };
    if (o.path !== file || o.type !== 'file') continue;
    if (!(typeof o.size === 'number' && Number.isSafeInteger(o.size) && o.size >= 0)) return null;
    const lfs = o.lfs as { oid?: unknown } | null | undefined;
    const oid = typeof lfs?.oid === 'string' && OID_RE.test(lfs.oid) ? lfs.oid : null;
    return { size: o.size, lfsOid: oid };
  }
  return null;
}

/** Tên cache của một phiên bản model. */
export function policyCacheName(repo: string, revision: string): string {
  return `${POLICY_CACHE_PREFIX}${repo}@${revision}`;
}

/** URL `resolve` của Hub cho một file trong repo model. */
export function hubResolveUrl(
  hubUrl: string,
  repo: string,
  revision: string,
  file: string,
): string {
  return `${hubUrl}/${repo}/resolve/${revision}/${file}`;
}

/** Kiểm tên repo và commit; sai thì `policy.load_failed`. Không IO. */
export function checkModelRef(repo: string, revision: string): void {
  if (!REPO_RE.test(repo))
    throw new PolicyError('policy.load_failed', `tên repo phải dạng <namespace>/<tên>: ${repo}`);
  if (!SHA_RE.test(revision))
    throw new PolicyError(
      'policy.load_failed',
      `revision phải là mã commit 40 ký tự (khoá cache), nhận: ${revision}`,
    );
}

const key = (file: string): string => CACHE_KEY_BASE + file;
const aborted = (): PolicyError => new PolicyError('policy.aborted', 'đã huỷ');

/** Chữ ký trong cache; thiếu, JSON lỗi hoặc sai C11 thì `null` (coi như chưa có). */
async function cachedSpec(cache: CacheLike): Promise<PolicySpec | null> {
  const s = await cache.match(key(SPEC_FILE));
  if (s === undefined) return null;
  try {
    return parsePolicySpec(JSON.parse(await s.text()));
  } catch {
    return null;
  }
}

/**
 * Main: đảm bảo model của commit nằm trong cache. Có đủ thì không gọi mạng. Thứ tự: chữ ký trước (nhỏ, model
 * không hợp lệ thì khỏi tải 137 MB), model ghi luồng vào cache, chữ ký ghi sau cùng nên cache dở (thiếu chữ
 * ký) coi như chưa có. Lỗi ghi (thường `QuotaExceededError`) xoá cache dở của commit đó.
 */
export async function downloadModelToCache(
  options: DownloadModelOptions,
): Promise<DownloadModelResult> {
  const { repo, revision, caches, signal } = options;
  checkModelRef(repo, revision);
  const hubUrl = options.hubUrl ?? 'https://huggingface.co';
  const name = policyCacheName(repo, revision);
  const progress = options.onProgress ?? ((): void => undefined);

  const dropOthers = async (): Promise<void> => {
    for (const k of await caches.keys())
      if (k.startsWith(POLICY_CACHE_PREFIX) && k !== name) await caches.delete(k);
  };

  const cache = await caches.open(name);
  const hitSpec = await cachedSpec(cache);
  const hitModel = hitSpec === null ? undefined : await cache.match(key(MODEL_FILE));
  if (hitSpec !== null && hitModel !== undefined) {
    const h = hitModel.headers.get(BYTES_HEADER);
    const bytes = h !== null && /^\d+$/.test(h) ? Number(h) : null;
    void hitModel.body?.cancel();
    progress({ file: MODEL_FILE, loaded: bytes ?? 0, total: bytes, fromCache: true });
    await dropOthers();
    return { spec: hitSpec, modelBytes: bytes, fromCache: true };
  }

  const get = async (file: string): Promise<Response> => {
    let res: Response;
    try {
      res = await options.fetch(
        hubResolveUrl(hubUrl, repo, revision, file),
        signal === undefined ? {} : { signal },
      );
    } catch (e) {
      if (isAborted(signal)) throw aborted();
      throw new PolicyError('policy.load_failed', `tải ${file}: ${String(e)}`, { retryable: true });
    }
    if (!res.ok) {
      throw new PolicyError('policy.load_failed', `tải ${file}: HTTP ${res.status}`, {
        retryable: res.status >= 500 || res.status === 429,
        detail: { status: res.status },
      });
    }
    return res;
  };

  const pathsInfo = async (): Promise<HubFileInfo> => {
    let res: Response;
    try {
      res = await options.fetch(hubPathsInfoUrl(hubUrl, repo, revision), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paths: [MODEL_FILE] }),
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (e) {
      if (isAborted(signal)) throw aborted();
      throw new PolicyError('policy.load_failed', `hỏi kích thước ${MODEL_FILE}: ${String(e)}`, {
        retryable: true,
      });
    }
    if (!res.ok) {
      throw new PolicyError(
        'policy.load_failed',
        `hỏi kích thước ${MODEL_FILE}: HTTP ${res.status}`,
        {
          retryable: res.status >= 500 || res.status === 429,
          detail: { status: res.status },
        },
      );
    }
    let parsed: HubFileInfo | null;
    try {
      parsed = parsePathsInfo(await res.json(), MODEL_FILE);
    } catch {
      parsed = null;
    }
    if (parsed === null) {
      throw new PolicyError('policy.load_failed', `repo không có ${MODEL_FILE} ở commit này`, {
        detail: { reason: 'no_size' },
      });
    }
    return parsed;
  };

  const specRes = await get(SPEC_FILE);
  let specText: string;
  try {
    specText = await specRes.text();
  } catch (e) {
    if (isAborted(signal)) throw aborted();
    throw new PolicyError('policy.load_failed', `tải ${SPEC_FILE}: ${String(e)}`, {
      retryable: true,
    });
  }
  let specRaw: unknown;
  try {
    specRaw = JSON.parse(specText);
  } catch {
    throw new PolicyError('policy.unsupported_model', `${SPEC_FILE} không phải JSON`);
  }
  const spec = parsePolicySpec(specRaw);

  const maxBytes = options.maxModelBytes ?? MAX_MODEL_BYTES;
  const tooLarge = (bytes: number): PolicyError =>
    new PolicyError(
      'policy.load_failed',
      `${MODEL_FILE} lớn hơn ${Math.round(maxBytes / 1024 / 1024)} MB, không tải`,
      { detail: { reason: 'too_large', bytes, maxBytes } },
    );
  // Số byte theo commit từ Hub: biết trước khi tải (trần byte) và so sau khi tải (tải thiếu, máy chủ cắt).
  const info = await pathsInfo();
  if (info.size > maxBytes) {
    await caches.delete(name).catch(() => false);
    throw tooLarge(info.size);
  }
  const modelRes = await get(MODEL_FILE);
  const lenHeader = modelRes.headers.get('content-length');
  const total = lenHeader !== null && /^\d+$/.test(lenHeader) ? Number(lenHeader) : null;
  if (total !== null && total > maxBytes) {
    void modelRes.body?.cancel().catch(() => undefined);
    await caches.delete(name).catch(() => false);
    throw tooLarge(total);
  }
  let overflow: PolicyError | null = null;
  let loaded = 0;
  let ended = false;
  progress({ file: MODEL_FILE, loaded, total, fromCache: false });
  // Không có luồng thì không đếm được byte trước khi đọc: từ chối thay vì đọc cả thân vào heap.
  const body = modelRes.body;
  if (body === null) {
    await caches.delete(name).catch(() => false);
    throw new PolicyError('policy.load_failed', `tải ${MODEL_FILE}: rỗng`, {
      detail: { reason: 'empty_body' },
    });
  }
  // Đếm byte trên đường ghi; không giữ bản sao.
  const counted = body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        if (isAborted(signal)) {
          ctl.error(aborted());
          return;
        }
        loaded += chunk.byteLength;
        if (loaded > maxBytes) {
          overflow = tooLarge(loaded);
          ctl.error(overflow);
          return;
        }
        progress({ file: MODEL_FILE, loaded, total, fromCache: false });
        ctl.enqueue(chunk);
      },
      flush() {
        ended = true;
      },
    }),
  );
  const headers: Record<string, string> = { 'content-type': 'application/octet-stream' };
  headers[BYTES_HEADER] = String(info.size);
  if (info.lfsOid !== null) headers[LFS_OID_HEADER] = info.lfsOid;

  const fail = async (e: PolicyError): Promise<never> => {
    await caches.delete(name).catch(() => false);
    throw e;
  };
  try {
    await cache.put(key(MODEL_FILE), new Response(counted, { headers }));
  } catch (e) {
    if (isAborted(signal) || (e instanceof PolicyError && e.code === 'policy.aborted'))
      return fail(aborted());
    if (overflow !== null) return fail(overflow);
    // Luồng tải đứt giữa chừng thì lỗi cũng đi qua `put`: tách khỏi lỗi ghi (`QuotaExceededError`).
    if (!ended && !(e instanceof Error && e.name === 'QuotaExceededError')) {
      return fail(
        new PolicyError('policy.load_failed', `tải ${MODEL_FILE}: ${String(e)}`, {
          retryable: true,
        }),
      );
    }
    return fail(cacheWriteError(e));
  }
  if (isAborted(signal)) return fail(aborted());
  if (loaded !== info.size) {
    return fail(
      new PolicyError(
        'policy.load_failed',
        `tải ${MODEL_FILE}: nhận ${loaded} byte, Hub ghi ${info.size} byte`,
        { retryable: true, detail: { reason: 'size_mismatch', bytes: loaded, size: info.size } },
      ),
    );
  }
  if (total !== null && loaded !== total) {
    return fail(
      new PolicyError('policy.load_failed', `tải ${MODEL_FILE}: nhận ${loaded}/${total} byte`, {
        retryable: true,
      }),
    );
  }
  try {
    await cache.put(
      key(SPEC_FILE),
      new Response(specText, { headers: { 'content-type': 'application/json' } }),
    );
  } catch (e) {
    return fail(cacheWriteError(e));
  }
  progress({ file: MODEL_FILE, loaded, total: loaded, fromCache: false });
  await dropOthers();
  return { spec, modelBytes: loaded, fromCache: false };
}

function cacheWriteError(e: unknown): PolicyError {
  const errName = e instanceof Error ? e.name : 'Error';
  return new PolicyError('policy.load_failed', `lưu model vào bộ nhớ trình duyệt: ${String(e)}`, {
    detail: { reason: 'cache_write', error: errName },
  });
}

/** Lỗi khi model chưa có trong cache; UI tải lại bằng `downloadModelToCache`. */
export function notCachedError(repo: string, revision: string): PolicyError {
  return new PolicyError(
    'policy.load_failed',
    `model ${repo}@${revision.slice(0, 7)} chưa có trong bộ nhớ trình duyệt`,
    { retryable: true, detail: { reason: 'not_cached' } },
  );
}

/** policy.worker: `OnnxPolicySource` chỉ đọc cache, không gọi mạng. */
export function cachedModelSource(ref: ModelRef): OnnxPolicySource {
  const { repo, revision, caches } = ref;
  checkModelRef(repo, revision);
  return {
    async load(signal?: AbortSignal): Promise<{ model: Uint8Array; spec: PolicySpec }> {
      // `open` tạo cache rỗng nếu chưa có; kiểm `keys` trước để không để lại cache rỗng.
      const name = policyCacheName(repo, revision);
      if (!(await caches.keys()).includes(name)) throw notCachedError(repo, revision);
      const cache = await caches.open(name);
      const spec = await cachedSpec(cache);
      const m = spec === null ? undefined : await cache.match(key(MODEL_FILE));
      if (spec === null || m === undefined) throw notCachedError(repo, revision);
      const model = new Uint8Array(await m.arrayBuffer());
      if (isAborted(signal)) throw aborted();
      const h = m.headers.get(BYTES_HEADER);
      if (h !== null && Number(h) !== model.byteLength) throw notCachedError(repo, revision);
      return { model, spec };
    },
  };
}
