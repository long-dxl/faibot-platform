// SPDX-License-Identifier: Apache-2.0
// Phiên Hugging Face của tab Studio (C10 `HubAuth`): OAuth dưới namespace cá nhân hoặc token fine-grained của tổ
// chức dán tay. Token chỉ nằm trong `HubAuth` (bộ nhớ của tab), mất khi tải lại trang; không ghi localStorage,
// sessionStorage, IndexedDB hay log (T4.4, ADR 0008 mục 9). sessionStorage chỉ giữ `code_verifier`/`nonce` của
// một lần chuyển hướng OAuth và bị xoá khi đổi mã xong.
import type { ContractError, HubAuth, HubSession, PkceStore } from '@faibotic/contracts';
import { createHubAuth } from '@faibotic/hub';

/** Trạng thái đăng nhập cho giao diện. Không chứa token. */
export interface HubState {
  readonly session: HubSession | null;
  readonly busy: boolean;
  readonly error: ContractError | null;
}

/** Lỗi bất kỳ → lỗi có mã; lỗi không mã thành `hub.network` (không lộ chuỗi gốc ra giao diện). */
export function toContractError(e: unknown): ContractError {
  if (typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'string') {
    const c = e as ContractError;
    return {
      code: c.code,
      message: c.message,
      ...(c.detail !== undefined ? { detail: c.detail } : {}),
    };
  }
  return { code: 'hub.network', message: e instanceof Error ? e.name : 'lỗi không rõ' };
}

/** Kho phiên Hub; một bản cho cả tab. */
export class HubStore {
  private state: HubState = { session: null, busy: false, error: null };
  private readonly listeners = new Set<() => void>();

  constructor(
    readonly auth: HubAuth,
    /** Có OAuth app (client ID) để đăng nhập bằng tài khoản cá nhân không. */
    readonly oauthEnabled: boolean,
  ) {
    this.state = { ...this.state, session: auth.session() };
  }

  readonly subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  readonly getSnapshot = (): HubState => this.state;

  private set(patch: Partial<HubState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  private async run<T>(fn: () => Promise<T>): Promise<T | undefined> {
    this.set({ busy: true, error: null });
    try {
      const v = await fn();
      this.set({ busy: false, session: this.auth.session() });
      return v;
    } catch (e) {
      this.set({ busy: false, session: this.auth.session(), error: toContractError(e) });
      return undefined;
    }
  }

  /** Dán token fine-grained của tổ chức; trả `true` khi đủ quyền. Bên gọi xoá ô nhập ngay sau lời gọi. */
  async useOrgToken(token: string, organization: string): Promise<boolean> {
    return (await this.run(() => this.auth.useOrgToken(token, organization))) !== undefined;
  }

  /** URL trang chấp thuận của HF; `undefined` khi lỗi (đã ghi vào `error`). */
  beginOAuth(redirectUrl: string): Promise<string | undefined> {
    return this.run(() => this.auth.beginOAuth({ redirectUrl }));
  }

  /** URL hiện tại có mã OAuth quay về thì đổi mã; trả `true` khi đã xử lý (thành công hay lỗi). */
  async completeOAuthIfCallback(url: string): Promise<boolean> {
    if (!this.oauthEnabled || !this.auth.hasOAuthCallback(url)) return false;
    await this.run(() => this.auth.completeOAuth(url));
    return true;
  }

  /** Báo lỗi từ thao tác khác dùng phiên này (ví dụ train) khi lỗi là của phiên: token hết hiệu lực. */
  noteError(e: ContractError): void {
    if (e.code === 'hub.unauthorized' || e.code === 'hub.not_signed_in') {
      this.set({ session: this.auth.session() });
    }
  }

  clearError(): void {
    this.set({ error: null });
  }

  logout(): void {
    this.auth.logout();
    this.set({ session: null, error: null });
  }
}

/** `PkceStore` trên sessionStorage của tab (chỉ `code_verifier`, `nonce`; không bao giờ là token). */
export function sessionPkceStore(storage: Storage): PkceStore {
  return {
    get: (k) => storage.getItem(k),
    set: (k, v) => storage.setItem(k, v),
    remove: (k) => storage.removeItem(k),
  };
}

let shared: HubStore | null = null;

/** Kho phiên Hub dùng chung của Studio (tạo khi cần lần đầu). */
export function hubStore(): HubStore {
  if (shared === null) {
    const clientId = (import.meta.env.VITE_HF_OAUTH_CLIENT_ID ?? '').trim();
    const auth = createHubAuth({ clientId, pkceStore: sessionPkceStore(sessionStorage) });
    shared = new HubStore(auth, clientId !== '');
  }
  return shared;
}
