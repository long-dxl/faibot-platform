// SPDX-License-Identifier: Apache-2.0
// C10. Đăng nhập Hugging Face, kiểm quyền, upload và tải file. Bên dùng: Studio (màn đăng nhập, upload),
// `packages/train` (tạo job dưới namespace đích, gửi token cho job qua `secrets`).
//
// Hai chế độ (ADR 0008 mục 9, chạy thật 21/11/2026):
// - `oauth`: OAuth PKCE, làm việc dưới namespace cá nhân. Token OAuth bị 403 dưới namespace tổ chức.
// - `org-token`: người dùng dán token fine-grained của tổ chức; kiểm ba quyền ngay khi dán, thiếu thì từ chối.
// Gói chỉ gửi token tới Hub: `https://huggingface.co` và `https://*.hf.co` (gồm endpoint OAuth đọc từ
// openid-configuration); host khác bị từ chối. v1 không có "ghi nhớ token".
// Token chỉ nằm trong bộ nhớ của đối tượng `HubAuth`: không vào localStorage, sessionStorage,
// IndexedDB, log, thông điệp lỗi hay `ContractError.detail`; ra ngoài chỉ qua `HubToken`. `code_verifier` và `nonce` của PKCE là ngoại lệ duy nhất được
// giữ qua lần chuyển hướng, trong `PkceStore` do Studio cài (sessionStorage), và bị xoá ngay sau khi
// đổi token, kể cả khi lỗi.
import type { ErrorCodeOf } from '../infra/errors.ts';

/** Chế độ đăng nhập: OAuth dưới namespace cá nhân, hoặc token fine-grained của tổ chức dán tay. */
export type HubAuthMode = 'oauth' | 'org-token';

/** Ba quyền Studio cần ở namespace đích: tạo repo, ghi repo, tạo job. */
export const HUB_CAPABILITIES = ['repo.create', 'repo.write', 'jobs.write'] as const;

/** Một quyền Studio cần ở namespace đích. */
export type HubCapability = (typeof HUB_CAPABILITIES)[number];

/** Scope OAuth Studio xin mặc định (tài liệu OAuth của HF, chạy thật 21/11/2026 cấp đủ). */
export const HUB_OAUTH_SCOPES = ['openid', 'profile', 'contribute-repos', 'jobs'] as const;

/** Cách kiểm quyền: đọc quyền của token từ `whoami-v2`, hoặc suy từ scope OAuth. Không tạo tài nguyên thật. */
export type CapabilitySource = 'whoami-v2' | 'oauth-scope';

/** Kết quả kiểm quyền: mỗi quyền có hay không, và các quyền còn thiếu theo thứ tự `HUB_CAPABILITIES`. */
export interface CapabilityCheck<S extends CapabilitySource = CapabilitySource> {
  readonly granted: Readonly<Record<HubCapability, boolean>>;
  readonly missing: readonly HubCapability[];
  readonly source: S;
}

/** Một tổ chức người dùng là thành viên; `sub` là mã ID cố định (24 ký tự hex), dùng cho `orgIds` của OAuth. */
export interface HubOrg {
  readonly name: string;
  readonly sub: string;
}

/** Phần chung của hai loại phiên; không chứa token. */
export interface HubSessionBase {
  /** Tên tài khoản người dùng. */
  readonly username: string;
  /** Namespace đích của repo và job: tên tài khoản (`oauth`) hoặc tên tổ chức (`org-token`). */
  readonly namespace: string;
  readonly orgs: readonly HubOrg[];
}

/** Phiên OAuth dưới namespace cá nhân; quyền suy từ scope được cấp. */
export interface OAuthSession extends HubSessionBase {
  readonly mode: 'oauth';
  /** Scope OAuth được cấp. */
  readonly scopes: readonly string[];
  readonly capabilities: CapabilityCheck<'oauth-scope'>;
  /** Hạn token theo `performance.timeOrigin + performance.now()` (ms); `null` khi Hub không báo hạn. */
  readonly expiresAtMs: number | null;
}

/** Phiên token fine-grained của tổ chức; quyền đọc từ `whoami-v2`; không có scope, không biết hạn. */
export interface OrgTokenSession extends HubSessionBase {
  readonly mode: 'org-token';
  readonly scopes: readonly [];
  readonly capabilities: CapabilityCheck<'whoami-v2'>;
  readonly expiresAtMs: null;
}

/** Phiên đăng nhập, phân biệt theo `mode`. */
export type HubSession = OAuthSession | OrgTokenSession;

/** Chuỗi thay token khi in, ghép chuỗi hay `JSON.stringify`. */
export const HUB_TOKEN_MASK = 'hf_***';

/**
 * Token bọc kín. `toString()` và `toJSON()` trả `HUB_TOKEN_MASK`; chỉ `reveal()` trả token thật, và chỉ
 * gọi ngay chỗ gắn header `Authorization` hoặc đưa vào `secrets` của job. Token thật không bao giờ
 * được đặt vào `ContractError.message` hay `ContractError.detail`.
 */
export interface HubToken {
  reveal(): string;
  toString(): string;
  toJSON(): string;
}

/**
 * Kho giữ `code_verifier` và `nonce` qua một lần chuyển hướng OAuth. Studio cài bằng `sessionStorage`;
 * gói `hub` không gọi web storage trực tiếp. Không bao giờ chứa token.
 */
export interface PkceStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

/** Tham số bắt đầu đăng nhập OAuth. */
export interface OAuthStartOptions {
  /** URL HF chuyển về sau khi người dùng chấp thuận; phải có trong danh sách của OAuth app. */
  readonly redirectUrl: string;
  /**
   * **Thử nghiệm.** `sub` của tổ chức muốn xin quyền (không phải tên; tên bị `invalid_request`). Mặc định
   * không xin. Chưa dùng được: token OAuth vẫn bị 403 dưới tổ chức (21/11/2026), và truyền `sub` chưa kiểm.
   */
  readonly orgSubs?: readonly string[];
}

/** Đăng nhập và giữ token trong bộ nhớ. Một đối tượng cho một tab. */
export interface HubAuth {
  /** URL trang chấp thuận của HF; sinh `code_verifier`, `nonce` mới và ghi vào `PkceStore`. */
  beginOAuth(options: OAuthStartOptions): Promise<string>;
  /** Có mã OAuth trong URL quay về không (để Studio quyết định gọi `completeOAuth`). */
  hasOAuthCallback(url: string): boolean;
  /** Đổi mã lấy token, đọc thông tin người dùng, xoá `code_verifier`/`nonce` khỏi `PkceStore` (kể cả khi lỗi). */
  completeOAuth(redirectedUrl: string): Promise<OAuthSession>;
  /**
   * Nhận token fine-grained dán tay và kiểm ba quyền ở `organization`. Đủ quyền thì giữ token và trả phiên
   * (`capabilities.missing` rỗng). Thiếu quyền thì ném `hub.missing_permission` với `detail.missing` là
   * danh sách quyền thiếu (phân cách bằng dấu phẩy, theo thứ tự `HUB_CAPABILITIES`) và không giữ token.
   */
  useOrgToken(token: string, organization: string): Promise<OrgTokenSession>;
  session(): HubSession | null;
  /** Token bọc kín để gắn header hoặc gửi cho job qua `secrets`; `null` khi chưa đăng nhập hoặc đã hết hạn. */
  accessToken(): HubToken | null;
  /** `fetch` có gắn `Authorization` chỉ khi URL thuộc host của Hub. */
  fetch(url: string, init?: RequestInit): Promise<Response>;
  /** Xoá token khỏi bộ nhớ. */
  logout(): void;
}

/** Loại repo trên Hub. */
export type HubRepoType = 'dataset' | 'model';

/** Một repo trên Hub, `name` dạng `<namespace>/<tên>`. */
export interface HubRepo {
  readonly type: HubRepoType;
  readonly name: string;
}

/** Một file cần upload; `path` là đường dẫn trong repo, dấu `/`. */
export interface UploadFile {
  readonly path: string;
  readonly content: Blob;
}

/** Pha của một lần upload. */
export type UploadPhase = 'checking' | 'hashing' | 'uploading' | 'committing' | 'retrying' | 'done';

/** Tiến độ upload; byte và file tính trên phần phải gửi, không gồm file đã có sẵn trên Hub. */
export interface UploadProgress {
  readonly phase: UploadPhase;
  readonly filesDone: number;
  readonly filesTotal: number;
  readonly bytesDone: number;
  readonly bytesTotal: number;
  /** Số lần thử lại đã dùng trong lần upload này. */
  readonly retries: number;
}

/** Yêu cầu upload. Gọi lại với cùng danh sách file sau khi lỗi thì chỉ gửi phần chưa có trên Hub. */
export interface UploadRequest {
  readonly repo: HubRepo;
  readonly files: readonly UploadFile[];
  readonly commitMessage: string;
  /** Tạo repo riêng tư nếu chưa có. */
  readonly createPrivate?: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: UploadProgress) => void;
}

/** Kết quả upload. */
export interface UploadResult {
  /** Mã commit đã tạo, theo thứ tự; rỗng khi mọi file đã có sẵn trên Hub. */
  readonly commits: readonly string[];
  readonly uploadedFiles: number;
  /** File bỏ qua vì Hub đã có đúng nội dung đó. */
  readonly skippedFiles: number;
  readonly retries: number;
}

/** Upload và tải file trên Hub bằng token của `HubAuth`. */
export interface HubClient {
  upload(request: UploadRequest): Promise<UploadResult>;
  /** Tải một file (kể cả repo riêng tư) theo revision; mặc định `main`. */
  download(repo: HubRepo, path: string, revision?: string, signal?: AbortSignal): Promise<Blob>;
}

/** Mã lỗi miền hub; thông điệp tiếng Việt nằm ở Studio. */
export const HUB_ERROR_CODES = [
  /** Chưa đăng nhập, hoặc token đã hết hạn. */
  'hub.not_signed_in',
  /** Hub trả 401: token sai hoặc đã bị thu hồi. */
  'hub.unauthorized',
  /** Hub trả 403 ở namespace đích (ví dụ token OAuth dưới tổ chức). */
  'hub.forbidden_namespace',
  /** Token thiếu quyền cần cho thao tác; `detail.missing` là các `HubCapability` thiếu, phân cách bằng dấu phẩy. */
  'hub.missing_permission',
  /** Hub trả 402: hết credit. */
  'hub.payment_required',
  'hub.not_found',
  'hub.rate_limited',
  /** Mất mạng hoặc Hub lỗi 5xx; làm lại được. */
  'hub.network',
  /** Đăng nhập OAuth lỗi: thiếu hoặc sai `code`, `state`, `nonce`, hoặc HF trả `error`. */
  'hub.oauth_failed',
  /** Không còn `code_verifier` trong kho (tab khác, hoặc đã dùng); phải đăng nhập lại. */
  'hub.oauth_state_missing',
  /** Token dán vào không phải dạng token HF, hoặc không phải token fine-grained cho tổ chức đó. */
  'hub.token_invalid',
  /** Tham số sai do bên gọi: tên repo, đường dẫn file rỗng, trùng hoặc có `..`. */
  'hub.invalid_argument',
  'hub.aborted',
] as const satisfies readonly ErrorCodeOf<'hub'>[];

/** Một mã lỗi hub đã khai báo. */
export type HubErrorCode = (typeof HUB_ERROR_CODES)[number];
