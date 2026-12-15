// SPDX-License-Identifier: Apache-2.0
// `HubAuth` (C10): OAuth PKCE dưới namespace cá nhân, hoặc token fine-grained của tổ chức dán tay.
// Token chỉ nằm trong trường riêng của đối tượng. `code_verifier` và `nonce` nằm trong `PkceStore`
// (Studio cài bằng sessionStorage) đúng một lần chuyển hướng và bị xoá trong `finally` của `completeOAuth`.
//
// Giao thức giống `oauthLoginUrl`/`oauthHandleRedirect` của `@huggingface/hub` 2.17.11 (state là JSON
// `{ nonce, redirectUri }`, S256), nhưng tự cài để: không chạm localStorage, nhận `fetch` tiêm vào
// (test bằng Hub giả), và gửi `client_id` khi đổi mã (RFC 6749 mục 4.1.3 cho client công khai).
import { pkceChallenge, randomString } from './crypto.ts';
import { HubError, errorFromStatus, toHubError } from './errors.ts';
import { sealToken } from './token.ts';
import {
  capabilitiesFromScopes,
  capabilitiesFromWhoAmI,
  orgsFromWhoAmI,
  tokenRole,
  type WhoAmIV2,
} from './permissions.ts';
import {
  HUB_OAUTH_SCOPES,
  type HubAuth,
  type HubOrg,
  type HubSession,
  type HubToken,
  type OAuthSession,
  type OrgTokenSession,
  type OAuthStartOptions,
  type PkceStore,
} from './contracts.ts';

/** Địa chỉ Hub mặc định. */
export const HUB_URL = 'https://huggingface.co';

/** Khoá trong `PkceStore`. Không khoá nào chứa token. */
export const PKCE_KEYS = {
  verifier: 'faibotic.hub.oauth.code_verifier',
  nonce: 'faibotic.hub.oauth.nonce',
} as const;

/** Hàm `fetch` tối thiểu mà gói dùng. */
export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** Tham số dựng `HubAuth`. */
export interface HubAuthOptions {
  /** Client ID của OAuth app (công khai, không phải bí mật). */
  readonly clientId: string;
  readonly pkceStore: PkceStore;
  readonly hubUrl?: string;
  readonly scopes?: readonly string[];
  readonly fetch?: FetchFn;
  /** Đồng hồ chung (ms); mặc định `performance.timeOrigin + performance.now()`. */
  readonly now?: () => number;
}

/**
 * Host được nhận token: `huggingface.co` và mọi tên dưới `hf.co`, chỉ qua HTTPS, cổng mặc định.
 * Áp cho `hubUrl` và cho `token_endpoint`, `userinfo_endpoint`, `authorization_endpoint` đọc từ
 * openid-configuration, để một cấu hình sai hay bị tráo không đưa mã OAuth hoặc token ra host lạ.
 */
export function isAllowedHubUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.port !== '' || u.username !== '' || u.password !== '')
    return false;
  const h = u.hostname.toLowerCase();
  return h === 'huggingface.co' || (h.endsWith('.hf.co') && h.length > '.hf.co'.length);
}

/** Ném `hub.invalid_argument` nếu URL không thuộc allowlist host của Hub. */
export function assertHubUrl(url: string, what: string): void {
  if (!isAllowedHubUrl(url)) {
    throw new HubError(
      'hub.invalid_argument',
      `${what}: host không thuộc huggingface.co hoặc *.hf.co`,
    );
  }
}

/** `sub` của tổ chức là ObjectId 24 hex; tên tổ chức bị HF từ chối (`invalid_request`). */
const ORG_SUB = /^[0-9a-f]{24}$/;
/** Token người dùng của HF: `hf_` + chữ và số. */
const HF_TOKEN = /^hf_[A-Za-z0-9]{20,}$/;

interface OpenIdConfig {
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly userinfo_endpoint: string;
}

interface Held {
  readonly token: HubToken;
  readonly session: HubSession;
}

/** Dựng `HubAuth`. Mỗi tab một đối tượng; token mất khi tải lại trang. */
export function createHubAuth(options: HubAuthOptions): HubAuth {
  const hubUrl = (options.hubUrl ?? HUB_URL).replace(/\/+$/, '');
  assertHubUrl(hubUrl, 'hubUrl');
  const hubOrigin = new URL(hubUrl).origin;
  const fetchFn: FetchFn = options.fetch ?? ((url, init) => fetch(url, init));
  const now = options.now ?? (() => performance.timeOrigin + performance.now());
  const store = options.pkceStore;
  const scopes = options.scopes ?? HUB_OAUTH_SCOPES;
  let held: Held | null = null;
  let openId: OpenIdConfig | null = null;

  async function openIdConfig(): Promise<OpenIdConfig> {
    if (openId !== null) return openId;
    const what = 'openid-configuration';
    let res: Response;
    try {
      res = await fetchFn(`${hubOrigin}/.well-known/openid-configuration`, {
        headers: { accept: 'application/json' },
      });
    } catch (e) {
      throw toHubError(e, what);
    }
    if (!res.ok) throw errorFromStatus(res.status, what);
    const j = (await res.json()) as Partial<OpenIdConfig>;
    if (
      typeof j.authorization_endpoint !== 'string' ||
      typeof j.token_endpoint !== 'string' ||
      typeof j.userinfo_endpoint !== 'string'
    ) {
      throw new HubError('hub.oauth_failed', `${what}: thiếu endpoint`);
    }
    for (const ep of [j.authorization_endpoint, j.token_endpoint, j.userinfo_endpoint]) {
      if (!isAllowedHubUrl(ep)) {
        throw new HubError(
          'hub.oauth_failed',
          `${what}: endpoint ngoài huggingface.co/*.hf.co bị từ chối`,
        );
      }
    }
    openId = {
      authorization_endpoint: j.authorization_endpoint,
      token_endpoint: j.token_endpoint,
      userinfo_endpoint: j.userinfo_endpoint,
    };
    return openId;
  }

  function current(): Held | null {
    if (held === null) return null;
    const exp = held.session.expiresAtMs;
    if (exp !== null && now() >= exp) {
      held = null;
      return null;
    }
    return held;
  }

  function isHubUrl(url: string): boolean {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return false;
    }
    return u.origin === hubOrigin;
  }

  return {
    async beginOAuth(start: OAuthStartOptions): Promise<string> {
      const orgSubs = start.orgSubs ?? [];
      for (const sub of orgSubs) {
        if (!ORG_SUB.test(sub)) {
          throw new HubError(
            'hub.oauth_failed',
            'orgSubs phải là mã sub 24 hex của tổ chức, không phải tên',
          );
        }
      }
      const cfg = await openIdConfig();
      const verifier = randomString(48);
      const nonce = randomString(16);
      const challenge = await pkceChallenge(verifier);
      store.set(PKCE_KEYS.verifier, verifier);
      store.set(PKCE_KEYS.nonce, nonce);
      const params = new URLSearchParams({
        client_id: options.clientId,
        scope: scopes.join(' '),
        response_type: 'code',
        redirect_uri: start.redirectUrl,
        state: JSON.stringify({ nonce, redirectUri: start.redirectUrl }),
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      if (orgSubs.length > 0) params.set('orgIds', orgSubs.join(','));
      return `${cfg.authorization_endpoint}?${params.toString()}`;
    },

    hasOAuthCallback(url: string): boolean {
      try {
        const q = new URL(url).searchParams;
        return q.has('code') || q.has('error');
      } catch {
        return false;
      }
    },

    async completeOAuth(redirectedUrl: string): Promise<OAuthSession> {
      const verifier = store.get(PKCE_KEYS.verifier);
      const nonce = store.get(PKCE_KEYS.nonce);
      try {
        const q = new URL(redirectedUrl).searchParams;
        const err = q.get('error');
        if (err !== null) {
          throw new HubError('hub.oauth_failed', `HF trả lỗi OAuth: ${err}`, {
            detail: { error: err },
          });
        }
        const code = q.get('code');
        const stateRaw = q.get('state');
        if (code === null || stateRaw === null) {
          throw new HubError('hub.oauth_failed', 'thiếu code hoặc state trong URL quay về');
        }
        if (verifier === null || nonce === null) {
          throw new HubError('hub.oauth_state_missing', 'không còn code_verifier/nonce trong kho');
        }
        let state: { nonce?: unknown; redirectUri?: unknown };
        try {
          state = JSON.parse(stateRaw) as { nonce?: unknown; redirectUri?: unknown };
        } catch {
          throw new HubError('hub.oauth_failed', 'state không phải JSON');
        }
        if (state.nonce !== nonce || typeof state.redirectUri !== 'string') {
          throw new HubError('hub.oauth_failed', 'state không khớp nonce của lần đăng nhập này');
        }
        const cfg = await openIdConfig();
        let tokenRes: Response;
        try {
          tokenRes = await fetchFn(cfg.token_endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              grant_type: 'authorization_code',
              code,
              redirect_uri: state.redirectUri,
              code_verifier: verifier,
              client_id: options.clientId,
            }).toString(),
          });
        } catch (e) {
          throw toHubError(e, 'đổi mã OAuth');
        }
        if (!tokenRes.ok) {
          throw new HubError('hub.oauth_failed', `đổi mã OAuth: HTTP ${tokenRes.status}`, {
            detail: { status: tokenRes.status },
          });
        }
        const tok = (await tokenRes.json()) as {
          access_token?: unknown;
          expires_in?: unknown;
          scope?: unknown;
        };
        if (typeof tok.access_token !== 'string') {
          throw new HubError('hub.oauth_failed', 'phản hồi token thiếu access_token');
        }
        const token = tok.access_token;
        const granted = typeof tok.scope === 'string' ? tok.scope.split(/\s+/).filter(Boolean) : [];
        let infoRes: Response;
        try {
          infoRes = await fetchFn(cfg.userinfo_endpoint, {
            headers: { authorization: `Bearer ${token}` },
          });
        } catch (e) {
          throw toHubError(e, 'userinfo');
        }
        if (!infoRes.ok) throw errorFromStatus(infoRes.status, 'userinfo');
        const info = (await infoRes.json()) as { preferred_username?: unknown; orgs?: unknown };
        if (typeof info.preferred_username !== 'string') {
          throw new HubError('hub.oauth_failed', 'userinfo thiếu preferred_username');
        }
        const orgs: HubOrg[] = [];
        if (Array.isArray(info.orgs)) {
          for (const o of info.orgs as unknown[]) {
            if (typeof o !== 'object' || o === null) continue;
            const { sub, preferred_username } = o as {
              sub?: unknown;
              preferred_username?: unknown;
            };
            if (typeof sub === 'string' && typeof preferred_username === 'string') {
              orgs.push({ name: preferred_username, sub });
            }
          }
        }
        const session: OAuthSession = {
          mode: 'oauth',
          username: info.preferred_username,
          namespace: info.preferred_username,
          orgs,
          scopes: granted,
          capabilities: capabilitiesFromScopes(granted),
          expiresAtMs: typeof tok.expires_in === 'number' ? now() + tok.expires_in * 1000 : null,
        };
        held = { token: sealToken(token), session };
        return session;
      } finally {
        store.remove(PKCE_KEYS.verifier);
        store.remove(PKCE_KEYS.nonce);
      }
    },

    async useOrgToken(token: string, organization: string): Promise<OrgTokenSession> {
      const t = token.trim();
      if (!HF_TOKEN.test(t)) {
        throw new HubError('hub.token_invalid', 'chuỗi dán vào không phải token HF', {
          detail: { reason: 'format' },
        });
      }
      const org = organization.trim();
      let res: Response;
      try {
        res = await fetchFn(`${hubUrl}/api/whoami-v2`, {
          headers: { authorization: `Bearer ${t}` },
        });
      } catch (e) {
        throw toHubError(e, 'whoami-v2');
      }
      if (!res.ok) throw errorFromStatus(res.status, 'whoami-v2');
      const who = (await res.json()) as WhoAmIV2;
      const role = tokenRole(who);
      if (role !== 'fineGrained') {
        // Token đọc/ghi cổ điển mở quyền mọi tổ chức của người dùng; ADR 0008 mục 9 chỉ nhận fine-grained.
        throw new HubError(
          'hub.token_invalid',
          `token không phải fine-grained (role=${role ?? '?'})`,
          {
            detail: { reason: 'not_fine_grained', role: role ?? '' },
          },
        );
      }
      if (typeof who.name !== 'string') {
        throw new HubError('hub.token_invalid', 'whoami-v2 thiếu tên người dùng');
      }
      const orgs = orgsFromWhoAmI(who);
      const match = orgs.find((o) => o.name.toLowerCase() === org.toLowerCase());
      const capabilities = capabilitiesFromWhoAmI(who, {
        name: match?.name ?? org,
        sub: match?.sub ?? null,
      });
      if (capabilities.missing.length > 0) {
        // Thiếu quyền: không giữ token, báo đúng quyền thiếu (QC2 WP-306).
        throw new HubError('hub.missing_permission', `token thiếu quyền ở ${org}`, {
          detail: { missing: capabilities.missing.join(','), organization: match?.name ?? org },
        });
      }
      const session: OrgTokenSession = {
        mode: 'org-token',
        username: who.name,
        namespace: match?.name ?? org,
        orgs,
        scopes: [],
        capabilities,
        expiresAtMs: null,
      };
      held = { token: sealToken(t), session };
      return session;
    },

    session(): HubSession | null {
      return current()?.session ?? null;
    },

    accessToken(): HubToken | null {
      return current()?.token ?? null;
    },

    async fetch(url: string, init?: RequestInit): Promise<Response> {
      const h = current();
      if (h === null || !isHubUrl(url)) return fetchFn(url, init);
      const headers = new Headers(init?.headers);
      headers.set('authorization', `Bearer ${h.token.reveal()}`);
      return fetchFn(url, { ...init, headers });
    },

    logout(): void {
      held = null;
    },
  };
}
