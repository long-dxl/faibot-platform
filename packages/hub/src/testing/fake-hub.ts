// SPDX-License-Identifier: Apache-2.0
// Hub giả cho test và e2e: OAuth PKCE, whoami-v2, tạo repo, paths-info, preupload, lô LFS kiểu
// `basic`, PUT lên kho giả, commit NDJSON, resolve (repo riêng tư cần token). Chỉ làm đủ phần
// giao thức mà `packages/hub` và `@huggingface/hub` (`commitIter`, không xet) dùng.
// Không gọi mạng thật. Có tiêm lỗi mạng để thử upload làm lại được (T3.8).
import { gitBlobOid, pkceChallenge, sha256Hex } from '../crypto.ts';

/** Gốc URL của Hub giả. */
export const FAKE_HUB_URL = 'https://hub.fake.hf.co';
const STORAGE = 'https://storage.fake.hf.co';

/** Quyền một token fine-grained ở một tổ chức. */
export interface FakeScoped {
  readonly org: string;
  readonly permissions: readonly string[];
}

/** Một token mà Hub giả nhận. */
export interface FakeToken {
  readonly user: string;
  /** `oauth`: token OAuth; `fineGrained`/`write`/`read`: token người dùng. */
  readonly role: 'oauth' | 'fineGrained' | 'write' | 'read';
  readonly scopes?: readonly string[];
  readonly scoped?: readonly FakeScoped[];
}

/** File lưu trong repo giả. */
interface StoredFile {
  readonly bytes: Uint8Array;
  readonly lfs: boolean;
}

interface FakeRepo {
  readonly isPrivate: boolean;
  readonly files: Map<string, StoredFile>;
  commits: number;
}

/** Một lỗi mạng tiêm vào: request khớp thì ném `TypeError` (trước khi xử lý, hoặc sau khi xử lý = mất phản hồi). */
export interface InjectedFault {
  readonly match: (method: string, url: URL) => boolean;
  /** `before`: ném trước khi xử lý; `after`: xử lý rồi ném (mất phản hồi); `status`: trả mã HTTP `status`. */
  readonly when: 'before' | 'after' | 'status';
  readonly status?: number;
  times: number;
}

/** Một dòng log request (không có header, nên không có token). */
export interface FakeRequestLog {
  readonly method: string;
  readonly url: string;
  readonly authorized: boolean;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function bodyBytes(init: RequestInit | undefined): Promise<Uint8Array> {
  const b = init?.body;
  if (b === undefined || b === null) return new Uint8Array();
  return new Uint8Array(await new Response(b).arrayBuffer());
}

/** Hub giả. `fetch` dùng thay `fetch` toàn cục. */
export class FakeHub {
  readonly url = FAKE_HUB_URL;
  readonly log: FakeRequestLog[] = [];
  readonly faults: InjectedFault[] = [];
  /** Số byte nhận qua PUT lên kho LFS giả. */
  lfsBytesReceived = 0;
  /** Số byte nội dung nhận trong commit (file thường, base64 đã giải). */
  inlineBytesReceived = 0;
  /** Khi đặt, `/oauth/token` trả lỗi này. */
  tokenEndpointStatus: number | null = null;
  /** Ghi đè endpoint trong openid-configuration (thử allowlist host). */
  openIdOverride: Record<string, string> = {};
  /** Kích thước tối thiểu để preupload trả `lfs`. */
  lfsThreshold = 1024;

  private readonly tokens = new Map<string, FakeToken>();
  private readonly repos = new Map<string, FakeRepo>();
  private readonly lfs = new Map<string, Uint8Array>();
  private readonly codes = new Map<
    string,
    { challenge: string; token: string; redirectUri: string }
  >();
  private readonly orgIds = new Map<string, string>();
  private nextId = 1;
  private readonly userOrgs: Record<string, { name: string; id: string }[]> = {};

  /** Thêm một tổ chức; trả `sub` (24 hex). */
  addOrg(name: string, members: readonly string[]): string {
    const id = (this.nextId++).toString(16).padStart(24, '0');
    this.orgIds.set(name, id);
    for (const m of members) (this.userOrgs[m] ??= []).push({ name, id });
    return id;
  }

  /** Đăng ký token. */
  addToken(token: string, info: FakeToken): void {
    this.tokens.set(token, info);
  }

  /** Tạo sẵn repo, ví dụ repo riêng tư có file. */
  seedRepo(
    type: string,
    name: string,
    isPrivate: boolean,
    files: Record<string, Uint8Array>,
  ): void {
    const repo: FakeRepo = { isPrivate, files: new Map(), commits: 1 };
    for (const [p, bytes] of Object.entries(files))
      repo.files.set(p, { bytes, lfs: bytes.byteLength >= this.lfsThreshold });
    this.repos.set(`${type}/${name}`, repo);
  }

  /** Nội dung file trong repo; `undefined` nếu không có. */
  file(type: string, name: string, path: string): Uint8Array | undefined {
    return this.repos.get(`${type}/${name}`)?.files.get(path)?.bytes;
  }

  /** Số commit của repo. */
  commitCount(type: string, name: string): number {
    return this.repos.get(`${type}/${name}`)?.commits ?? 0;
  }

  /**
   * Người dùng chấp thuận trên trang HF: nhận URL authorize, trả URL quay về có `code` và `state`.
   * `token` là token OAuth sẽ cấp khi đổi mã.
   */
  approve(authorizeUrl: string, token: string): string {
    const u = new URL(authorizeUrl);
    const q = u.searchParams;
    const redirect = q.get('redirect_uri') ?? '';
    const code = `code-${this.nextId++}`;
    this.codes.set(code, {
      challenge: q.get('code_challenge') ?? '',
      token,
      redirectUri: redirect,
    });
    const back = new URL(redirect);
    back.searchParams.set('code', code);
    back.searchParams.set('state', q.get('state') ?? '');
    return back.toString();
  }

  /** `fetch` của Hub giả. */
  readonly fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const auth = new Headers(init?.headers).get('authorization');
    const token = auth?.startsWith('Bearer ') === true ? auth.slice(7) : null;
    this.log.push({ method, url: url.toString(), authorized: token !== null });
    if (init?.signal?.aborted === true) throw new DOMException('Aborted', 'AbortError');
    // Mạng thật trả lời sau ít nhất một vòng sự kiện; giữ đúng thứ tự đó cho thư viện.
    await new Promise((r) => setTimeout(r, 0));
    const fault = this.faults.find((f) => f.times > 0 && f.match(method, url));
    if (fault?.when === 'before') {
      fault.times -= 1;
      throw new TypeError('fetch failed');
    }
    if (fault?.when === 'status') {
      fault.times -= 1;
      return json({ error: 'injected' }, fault.status ?? 503);
    }
    const res = await this.route(method, url, init, token);
    if (fault?.when === 'after') {
      fault.times -= 1;
      throw new TypeError('fetch failed');
    }
    return res;
  };

  private who(token: string | null): FakeToken | null {
    return token === null ? null : (this.tokens.get(token) ?? null);
  }

  private canWrite(t: FakeToken, ns: string): boolean {
    if (t.role === 'oauth') return ns === t.user;
    if (t.role === 'write') return true;
    if (t.role === 'read') return false;
    if (ns === t.user) return false;
    return (t.scoped ?? []).some((s) => s.org === ns && s.permissions.includes('repo.write'));
  }

  private async route(
    method: string,
    url: URL,
    init: RequestInit | undefined,
    token: string | null,
  ): Promise<Response> {
    const p = url.pathname;
    if (url.origin === STORAGE) return this.storagePut(method, p, init);
    if (url.origin !== FAKE_HUB_URL) return json({ error: 'unknown host' }, 404);

    if (p === '/.well-known/openid-configuration') {
      return json({
        authorization_endpoint: `${FAKE_HUB_URL}/oauth/authorize`,
        token_endpoint: `${FAKE_HUB_URL}/oauth/token`,
        userinfo_endpoint: `${FAKE_HUB_URL}/oauth/userinfo`,
        ...this.openIdOverride,
      });
    }
    if (p === '/oauth/token' && method === 'POST') return this.oauthToken(init);
    if (p === '/oauth/userinfo') {
      const t = this.who(token);
      if (t === null) return json({ error: 'unauthorized' }, 401);
      return json({
        sub: `user-${t.user}`,
        preferred_username: t.user,
        orgs: (this.userOrgs[t.user] ?? []).map((o) => ({
          sub: o.id,
          preferred_username: o.name,
          name: o.name,
        })),
      });
    }
    if (p === '/api/whoami-v2') {
      const t = this.who(token);
      if (t === null) return json({ error: 'Invalid credentials' }, 401);
      return json({
        type: 'user',
        name: t.user,
        orgs: (this.userOrgs[t.user] ?? []).map((o) => ({ type: 'org', name: o.name, id: o.id })),
        auth: {
          type: t.role === 'oauth' ? 'oauth' : 'access_token',
          accessToken: {
            displayName: 'fake',
            role: t.role === 'oauth' ? 'write' : t.role,
            createdAt: '2026-11-21T00:00:00.000Z',
            ...(t.role === 'fineGrained'
              ? {
                  fineGrained: {
                    scoped: (t.scoped ?? []).map((s) => ({
                      entity: {
                        _id: this.orgIds.get(s.org) ?? '0'.repeat(24),
                        type: 'org',
                        name: s.org,
                      },
                      permissions: s.permissions,
                    })),
                    global: [],
                  },
                }
              : {}),
          },
        },
      });
    }
    if (p === '/api/repos/create' && method === 'POST') {
      const t = this.who(token);
      if (t === null) return json({ error: 'unauthorized' }, 401);
      const body = JSON.parse(new TextDecoder().decode(await bodyBytes(init))) as {
        type: string;
        name: string;
        organization?: string;
        private?: boolean;
      };
      const ns = body.organization ?? t.user;
      if (!this.canWrite(t, ns)) return json({ error: 'forbidden' }, 403);
      const key = `${body.type}/${ns}/${body.name}`;
      if (this.repos.has(key)) return json({ error: 'exists' }, 409);
      this.repos.set(key, { isPrivate: body.private ?? false, files: new Map(), commits: 0 });
      return json({ url: `${FAKE_HUB_URL}/${body.type}s/${ns}/${body.name}` });
    }
    const api =
      /^\/api\/(dataset|model)s\/([^/]+)\/([^/]+)\/(paths-info|preupload|commit)\/main$/.exec(p);
    if (api !== null && method === 'POST') {
      const [, type, ns, name, op] = api as unknown as [string, string, string, string, string];
      const repo = this.repos.get(`${type}/${ns}/${name}`);
      const t = this.who(token);
      if (repo === undefined) return json({ error: 'not found' }, 404);
      if (repo.isPrivate && (t === null || !this.canRead(t, ns)))
        return json({ error: 'not found' }, 404);
      const raw = new TextDecoder().decode(await bodyBytes(init));
      if (op === 'paths-info') return this.pathsInfo(repo, raw);
      if (t === null || !this.canWrite(t, ns)) return json({ error: 'forbidden' }, 403);
      if (op === 'preupload') {
        const b = JSON.parse(raw) as { files: { path: string; size: number }[] };
        return json({
          files: b.files.map((f) => ({
            path: f.path,
            uploadMode: f.size >= this.lfsThreshold ? 'lfs' : 'regular',
          })),
        });
      }
      return this.commit(repo, raw);
    }
    const batch = /^\/(?:(dataset)s\/)?([^/]+)\/([^/]+)\.git\/info\/lfs\/objects\/batch$/.exec(p);
    if (batch !== null && method === 'POST') {
      const ns = batch[2] ?? '';
      const t = this.who(token);
      if (t === null || !this.canWrite(t, ns)) return json({ error: 'forbidden' }, 403);
      const b = JSON.parse(new TextDecoder().decode(await bodyBytes(init))) as {
        objects: { oid: string; size: number }[];
      };
      return json({
        transfer: 'basic',
        objects: b.objects.map((o) =>
          this.lfs.has(o.oid)
            ? { oid: o.oid, size: o.size }
            : {
                oid: o.oid,
                size: o.size,
                actions: { upload: { href: `${STORAGE}/lfs/${o.oid}` } },
              },
        ),
      });
    }
    const resolve = /^\/(?:(datasets)\/)?([^/]+)\/([^/]+)\/resolve\/([^/]+)\/(.+)$/.exec(p);
    if (resolve !== null && method === 'GET') {
      const type = resolve[1] === 'datasets' ? 'dataset' : 'model';
      const ns = resolve[2] ?? '';
      const repo = this.repos.get(`${type}/${ns}/${resolve[3] ?? ''}`);
      const t = this.who(token);
      if (repo === undefined || (repo.isPrivate && (t === null || !this.canRead(t, ns)))) {
        return json({ error: 'not found' }, repo === undefined || t !== null ? 404 : 401);
      }
      const f = repo.files.get(decodeURIComponent(resolve[5] ?? ''));
      if (f === undefined) return json({ error: 'entry not found' }, 404);
      return new Response(f.bytes.slice(), { status: 200 });
    }
    return json({ error: `no route ${method} ${p}` }, 404);
  }

  private canRead(t: FakeToken, ns: string): boolean {
    if (ns === t.user) return true;
    if (t.role === 'fineGrained') return (t.scoped ?? []).some((s) => s.org === ns);
    return (this.userOrgs[t.user] ?? []).some((o) => o.name === ns);
  }

  private async oauthToken(init: RequestInit | undefined): Promise<Response> {
    if (this.tokenEndpointStatus !== null)
      return json({ error: 'server_error' }, this.tokenEndpointStatus);
    const q = new URLSearchParams(new TextDecoder().decode(await bodyBytes(init)));
    const code = q.get('code') ?? '';
    const entry = this.codes.get(code);
    if (entry === undefined) return json({ error: 'invalid_grant' }, 400);
    this.codes.delete(code);
    if ((await pkceChallenge(q.get('code_verifier') ?? '')) !== entry.challenge) {
      return json({ error: 'invalid_grant', error_description: 'PKCE' }, 400);
    }
    if (q.get('redirect_uri') !== entry.redirectUri) return json({ error: 'invalid_grant' }, 400);
    const t = this.tokens.get(entry.token);
    return json({
      access_token: entry.token,
      token_type: 'bearer',
      expires_in: 28_800,
      scope: (t?.scopes ?? []).join(' '),
    });
  }

  private async pathsInfo(repo: FakeRepo, raw: string): Promise<Response> {
    const b = JSON.parse(raw) as { paths: string[] };
    const out: unknown[] = [];
    for (const path of b.paths) {
      const f = repo.files.get(path);
      if (f === undefined) continue;
      const ab = f.bytes.slice().buffer;
      out.push(
        f.lfs
          ? {
              type: 'file',
              path,
              size: f.bytes.byteLength,
              oid: 'pointer',
              lfs: { oid: await sha256Hex(ab), size: f.bytes.byteLength },
            }
          : { type: 'file', path, size: f.bytes.byteLength, oid: await gitBlobOid(ab) },
      );
    }
    return json(out);
  }

  private commit(repo: FakeRepo, raw: string): Response {
    const lines = raw.split('\n').filter((l) => l !== '');
    const staged: [string, StoredFile][] = [];
    for (const line of lines) {
      const { key, value } = JSON.parse(line) as { key: string; value: Record<string, unknown> };
      if (key === 'file') {
        const bytes = b64decode(String(value['content']));
        this.inlineBytesReceived += bytes.byteLength;
        staged.push([String(value['path']), { bytes, lfs: false }]);
      } else if (key === 'lfsFile') {
        const bytes = this.lfs.get(String(value['oid']));
        if (bytes === undefined)
          return json({ error: `LFS object missing: ${String(value['path'])}` }, 422);
        staged.push([String(value['path']), { bytes, lfs: true }]);
      }
    }
    for (const [path, f] of staged) repo.files.set(path, f);
    repo.commits += 1;
    const oid = repo.commits.toString(16).padStart(40, '0');
    return json({ commitOid: oid, commitUrl: `${FAKE_HUB_URL}/commit/${oid}`, hookOutput: '' });
  }

  private async storagePut(
    method: string,
    p: string,
    init: RequestInit | undefined,
  ): Promise<Response> {
    const m = /^\/lfs\/([0-9a-f]{64})$/.exec(p);
    if (method !== 'PUT' || m === null) return json({ error: 'bad storage request' }, 400);
    const bytes = await bodyBytes(init);
    const oid = m[1] ?? '';
    if ((await sha256Hex(bytes.slice().buffer)) !== oid)
      return json({ error: 'sha mismatch' }, 400);
    this.lfsBytesReceived += bytes.byteLength;
    this.lfs.set(oid, bytes);
    return new Response(null, { status: 200 });
  }
}
