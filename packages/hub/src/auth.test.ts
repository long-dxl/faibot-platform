// SPDX-License-Identifier: Apache-2.0
// T3.8 (phần đăng nhập), T4.4 (phần token): OAuth PKCE và token fine-grained của tổ chức trên Hub giả.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PKCE_KEYS, createHubAuth } from './auth.ts';
import type { PkceStore } from './contracts.ts';
import { inspect } from 'node:util';
import { HUB_TOKEN_MASK } from './contracts.ts';
import { HubError } from './errors.ts';
import { FAKE_HUB_URL, FakeHub } from './testing/fake-hub.ts';

const OAUTH_TOKEN = 'hf_oauthAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const ORG_TOKEN = 'hf_orgBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const REDIRECT = 'http://localhost:5173/oauth/callback';

/** Kho giả thay sessionStorage, ghi lại mọi giá trị từng được ghi. */
function memoryStore(): PkceStore & { data: Map<string, string>; everWritten: string[] } {
  const data = new Map<string, string>();
  const everWritten: string[] = [];
  return {
    data,
    everWritten,
    get: (k) => data.get(k) ?? null,
    set: (k, v) => {
      everWritten.push(`${k}=${v}`);
      data.set(k, v);
    },
    remove: (k) => {
      data.delete(k);
    },
  };
}

function setup(): { hub: FakeHub; store: ReturnType<typeof memoryStore>; clock: { t: number } } {
  const hub = new FakeHub();
  hub.addToken(OAUTH_TOKEN, {
    user: 'alice',
    role: 'oauth',
    scopes: ['openid', 'profile', 'contribute-repos', 'jobs'],
  });
  return { hub, store: memoryStore(), clock: { t: 1_000_000 } };
}

function makeAuth(s: ReturnType<typeof setup>) {
  return createHubAuth({
    clientId: 'client-123',
    pkceStore: s.store,
    hubUrl: FAKE_HUB_URL,
    fetch: s.hub.fetch,
    now: () => s.clock.t,
  });
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(HubError);
    return (e as HubError).code;
  }
  throw new Error('không ném lỗi');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('OAuth PKCE', () => {
  it('đăng nhập đủ vòng; kho chỉ giữ verifier/nonce qua chuyển hướng rồi trống; không lúc nào có token', async () => {
    const s = setup();
    const auth = makeAuth(s);
    const url = await auth.beginOAuth({ redirectUrl: REDIRECT });
    const q = new URL(url).searchParams;
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('scope')).toBe('openid profile contribute-repos jobs');
    expect(q.has('orgIds')).toBe(false);
    expect([...s.store.data.keys()].sort()).toEqual([PKCE_KEYS.nonce, PKCE_KEYS.verifier].sort());

    const back = s.hub.approve(url, OAUTH_TOKEN);
    expect(auth.hasOAuthCallback(back)).toBe(true);
    const session = await auth.completeOAuth(back);

    expect(session).toMatchObject({ mode: 'oauth', username: 'alice', namespace: 'alice' });
    expect(session.capabilities.missing).toEqual([]);
    expect(session.capabilities.source).toBe('oauth-scope');
    expect(session.expiresAtMs).toBe(1_000_000 + 28_800_000);
    expect(auth.accessToken()?.reveal()).toBe(OAUTH_TOKEN);
    expect(s.store.data.size).toBe(0);
    expect(s.store.everWritten.join('\n')).not.toContain(OAUTH_TOKEN);
    expect(JSON.stringify(session)).not.toContain(OAUTH_TOKEN);
  });

  it('xoá verifier/nonce khi đổi mã lỗi', async () => {
    const s = setup();
    const auth = makeAuth(s);
    const back = s.hub.approve(await auth.beginOAuth({ redirectUrl: REDIRECT }), OAUTH_TOKEN);
    s.hub.tokenEndpointStatus = 500;
    expect(await codeOf(auth.completeOAuth(back))).toBe('hub.oauth_failed');
    expect(s.store.data.size).toBe(0);
    expect(auth.session()).toBeNull();
  });

  it('state sai nonce bị từ chối và kho vẫn được xoá', async () => {
    const s = setup();
    const auth = makeAuth(s);
    const back = new URL(
      s.hub.approve(await auth.beginOAuth({ redirectUrl: REDIRECT }), OAUTH_TOKEN),
    );
    back.searchParams.set('state', JSON.stringify({ nonce: 'khác', redirectUri: REDIRECT }));
    expect(await codeOf(auth.completeOAuth(back.toString()))).toBe('hub.oauth_failed');
    expect(s.store.data.size).toBe(0);
  });

  it('dùng lại URL quay về lần hai thì báo mất trạng thái', async () => {
    const s = setup();
    const auth = makeAuth(s);
    const back = s.hub.approve(await auth.beginOAuth({ redirectUrl: REDIRECT }), OAUTH_TOKEN);
    await auth.completeOAuth(back);
    expect(await codeOf(auth.completeOAuth(back))).toBe('hub.oauth_state_missing');
  });

  it('HF trả error trong URL quay về', async () => {
    const s = setup();
    const auth = makeAuth(s);
    await auth.beginOAuth({ redirectUrl: REDIRECT });
    expect(await codeOf(auth.completeOAuth(`${REDIRECT}?error=access_denied`))).toBe(
      'hub.oauth_failed',
    );
    expect(s.store.data.size).toBe(0);
  });

  it('orgIds nhận sub 24 hex, từ chối tên tổ chức', async () => {
    const s = setup();
    const sub = s.hub.addOrg('lab', ['alice']);
    const auth = makeAuth(s);
    const url = await auth.beginOAuth({ redirectUrl: REDIRECT, orgSubs: [sub] });
    expect(new URL(url).searchParams.get('orgIds')).toBe(sub);
    expect(await codeOf(auth.beginOAuth({ redirectUrl: REDIRECT, orgSubs: ['lab'] }))).toBe(
      'hub.oauth_failed',
    );
    const session = await auth.completeOAuth(s.hub.approve(url, OAUTH_TOKEN));
    expect(session.orgs).toEqual([{ name: 'lab', sub }]);
    expect(session.namespace).toBe('alice');
  });

  it('token hết hạn thì không còn trả ra', async () => {
    const s = setup();
    const auth = makeAuth(s);
    await auth.completeOAuth(
      s.hub.approve(await auth.beginOAuth({ redirectUrl: REDIRECT }), OAUTH_TOKEN),
    );
    s.clock.t += 28_800_000;
    expect(auth.accessToken()).toBeNull();
    expect(auth.session()).toBeNull();
  });

  it('logout xoá token', async () => {
    const s = setup();
    const auth = makeAuth(s);
    await auth.completeOAuth(
      s.hub.approve(await auth.beginOAuth({ redirectUrl: REDIRECT }), OAUTH_TOKEN),
    );
    auth.logout();
    expect(auth.accessToken()).toBeNull();
  });
});

describe('token fine-grained của tổ chức', () => {
  function withOrg(permissions: readonly string[], org = 'lab') {
    const s = setup();
    s.hub.addOrg('lab', ['alice']);
    s.hub.addToken(ORG_TOKEN, {
      user: 'alice',
      role: 'fineGrained',
      scoped: [{ org, permissions }],
    });
    return s;
  }

  it('đủ ba quyền: không thiếu gì, namespace là tổ chức', async () => {
    const s = withOrg(['repo.content.read', 'repo.write', 'job.write']);
    const session = await makeAuth(s).useOrgToken(`  ${ORG_TOKEN}\n`, 'Lab');
    expect(session).toMatchObject({
      mode: 'org-token',
      username: 'alice',
      namespace: 'lab',
      scopes: [],
    });
    expect(session.capabilities).toEqual({
      granted: { 'repo.create': true, 'repo.write': true, 'jobs.write': true },
      missing: [],
      source: 'whoami-v2',
    });
  });

  async function missingOf(
    s: ReturnType<typeof setup>,
  ): Promise<{ code: string; missing: unknown; kept: boolean }> {
    const auth = makeAuth(s);
    try {
      await auth.useOrgToken(ORG_TOKEN, 'lab');
    } catch (e) {
      const he = e as HubError;
      return {
        code: he.code,
        missing: he.detail['missing'],
        kept: auth.accessToken() !== null || auth.session() !== null,
      };
    }
    return { code: 'không lỗi', missing: null, kept: true };
  }

  it('thiếu quyền Jobs: ném hub.missing_permission, báo đúng quyền thiếu, không giữ token', async () => {
    const r = await missingOf(withOrg(['repo.content.read', 'repo.write']));
    expect(r).toEqual({ code: 'hub.missing_permission', missing: 'jobs.write', kept: false });
  });

  it('chỉ có quyền đọc: thiếu cả ba', async () => {
    const r = await missingOf(withOrg(['repo.content.read']));
    expect(r).toEqual({
      code: 'hub.missing_permission',
      missing: 'repo.create,repo.write,jobs.write',
      kept: false,
    });
  });

  it('quyền cấp cho tổ chức khác không tính', async () => {
    const r = await missingOf(withOrg(['repo.write', 'job.write'], 'other'));
    expect(r.missing).toBe('repo.create,repo.write,jobs.write');
  });

  it('thiếu quyền sau một phiên cũ: phiên cũ không bị thay bằng token thiếu quyền', async () => {
    const s = withOrg(['repo.content.read']);
    s.hub.addToken('hf_fullDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD', {
      user: 'alice',
      role: 'fineGrained',
      scoped: [{ org: 'lab', permissions: ['repo.write', 'job.write'] }],
    });
    const auth = makeAuth(s);
    await auth.useOrgToken('hf_fullDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD', 'lab');
    expect(await codeOf(auth.useOrgToken(ORG_TOKEN, 'lab'))).toBe('hub.missing_permission');
    expect(auth.accessToken()?.reveal()).toBe('hf_fullDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD');
  });

  it('token cổ điển (write) bị từ chối, không giữ lại', async () => {
    const s = setup();
    s.hub.addToken(ORG_TOKEN, { user: 'alice', role: 'write' });
    const auth = makeAuth(s);
    expect(await codeOf(auth.useOrgToken(ORG_TOKEN, 'lab'))).toBe('hub.token_invalid');
    expect(auth.accessToken()).toBeNull();
  });

  it('chuỗi không phải token: từ chối, không gọi mạng', async () => {
    const s = setup();
    const auth = makeAuth(s);
    expect(await codeOf(auth.useOrgToken('mật khẩu của tôi', 'lab'))).toBe('hub.token_invalid');
    expect(s.hub.log).toHaveLength(0);
  });

  it('token bị thu hồi (401): báo unauthorized, thông điệp không chứa token', async () => {
    const s = setup();
    const auth = makeAuth(s);
    try {
      await auth.useOrgToken(ORG_TOKEN, 'lab');
      expect.unreachable();
    } catch (e) {
      expect((e as HubError).code).toBe('hub.unauthorized');
      expect(JSON.stringify(e) + String(e)).not.toContain(ORG_TOKEN);
    }
  });
});

describe('fetch của HubAuth', () => {
  it('chỉ gắn token cho host của Hub', async () => {
    const s = setup();
    s.hub.addOrg('lab', ['alice']);
    s.hub.addToken(ORG_TOKEN, {
      user: 'alice',
      role: 'fineGrained',
      scoped: [{ org: 'lab', permissions: ['repo.write', 'job.write'] }],
    });
    const seen: { url: string; auth: string | null }[] = [];
    const auth = createHubAuth({
      clientId: 'c',
      pkceStore: memoryStore(),
      hubUrl: FAKE_HUB_URL,
      fetch: (url, init) => {
        seen.push({ url, auth: new Headers(init?.headers).get('authorization') });
        return s.hub.fetch(url, init);
      },
    });
    await auth.useOrgToken(ORG_TOKEN, 'lab');
    seen.length = 0;
    await auth.fetch(`${FAKE_HUB_URL}/api/whoami-v2`);
    await auth.fetch('https://storage.fake.hf.co/lfs/x', { method: 'PUT' });
    await auth.fetch('https://evil.example/steal').catch(() => undefined);
    expect(seen.map((x) => x.auth !== null)).toEqual([true, false, false]);
  });
});

describe('allowlist host của Hub', () => {
  it('hubUrl ngoài huggingface.co/*.hf.co bị từ chối', () => {
    for (const bad of [
      'https://evil.example',
      'http://huggingface.co',
      'https://huggingface.co.evil.example',
      'https://evilhf.co',
      'https://hf.co.evil.example',
      'https://huggingface.co:8443',
      'not a url',
    ]) {
      expect(
        () => createHubAuth({ clientId: 'c', pkceStore: memoryStore(), hubUrl: bad }),
        bad,
      ).toThrow(expect.objectContaining({ code: 'hub.invalid_argument' }));
    }
    expect(() => createHubAuth({ clientId: 'c', pkceStore: memoryStore() })).not.toThrow();
    expect(() =>
      createHubAuth({ clientId: 'c', pkceStore: memoryStore(), hubUrl: FAKE_HUB_URL }),
    ).not.toThrow();
  });

  for (const key of ['token_endpoint', 'userinfo_endpoint', 'authorization_endpoint'] as const) {
    it(`${key} trỏ ra host lạ: từ chối, không gửi mã OAuth hay token đi`, async () => {
      const s = setup();
      s.hub.openIdOverride = { [key]: 'https://evil.example/steal' };
      const auth = makeAuth(s);
      if (key === 'authorization_endpoint') {
        expect(await codeOf(auth.beginOAuth({ redirectUrl: REDIRECT }))).toBe('hub.oauth_failed');
      } else {
        s.hub.openIdOverride = {};
        const url = await auth.beginOAuth({ redirectUrl: REDIRECT });
        const back = s.hub.approve(url, OAUTH_TOKEN);
        const auth2 = makeAuth(s);
        s.hub.openIdOverride = { [key]: 'https://evil.example/steal' };
        expect(await codeOf(auth2.completeOAuth(back))).toBe('hub.oauth_failed');
      }
      expect(s.hub.log.some((l) => l.url.includes('evil.example'))).toBe(false);
      expect(s.store.data.size).toBe(0);
    });
  }
});

describe('HubToken bọc kín', () => {
  it('String, JSON, util.inspect, structuredClone không lộ token; chỉ reveal() trả token', async () => {
    const s = setup();
    const auth = makeAuth(s);
    await auth.completeOAuth(
      s.hub.approve(await auth.beginOAuth({ redirectUrl: REDIRECT }), OAUTH_TOKEN),
    );
    const t = auth.accessToken();
    expect(t).not.toBeNull();
    expect(String(t)).toBe(HUB_TOKEN_MASK);
    expect(`Bearer ${String(t)}`).not.toContain(OAUTH_TOKEN);
    expect(JSON.stringify({ t, session: auth.session() })).not.toContain(OAUTH_TOKEN);
    expect(inspect(t, { showHidden: true, depth: 5 })).not.toContain(OAUTH_TOKEN);
    expect(JSON.stringify(structuredClone(t))).not.toContain(OAUTH_TOKEN);
    expect(t?.reveal()).toBe(OAUTH_TOKEN);
  });

  it('ContractError.detail và message không chứa token, kể cả khi bên gọi lỡ đưa vào', () => {
    const e = new HubError('hub.unauthorized', `lỗi với ${ORG_TOKEN}`, {
      detail: { header: `Bearer ${ORG_TOKEN}`, status: 401 },
    });
    expect(e.message).not.toContain(ORG_TOKEN);
    expect(JSON.stringify(e.detail)).not.toContain(ORG_TOKEN);
    expect(e.detail['status']).toBe(401);
  });
});

describe('T4.4: token không vào log', () => {
  it('cả hai chế độ: console không in token, URL request không chứa token', async () => {
    const lines: string[] = [];
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
        lines.push(a.map(String).join(' '));
      });
    }
    const s = setup();
    s.hub.addOrg('lab', ['alice']);
    s.hub.addToken(ORG_TOKEN, {
      user: 'alice',
      role: 'fineGrained',
      scoped: [{ org: 'lab', permissions: ['repo.write', 'job.write'] }],
    });
    const auth = makeAuth(s);
    await auth.completeOAuth(
      s.hub.approve(await auth.beginOAuth({ redirectUrl: REDIRECT }), OAUTH_TOKEN),
    );
    await auth.useOrgToken(ORG_TOKEN, 'lab');
    const errs: unknown[] = [];
    await auth
      .useOrgToken('hf_wrongCCCCCCCCCCCCCCCCCCCCCCCCCCCC', 'lab')
      .catch((e: unknown) => errs.push(e));
    s.hub.addToken(ORG_TOKEN.replace('B', 'D'), { user: 'alice', role: 'write' });
    await auth.useOrgToken(ORG_TOKEN.replace('B', 'D'), 'lab').catch((e: unknown) => errs.push(e));
    expect(errs).toHaveLength(2);
    for (const e of errs) {
      const he = e as HubError;
      lines.push(he.message, JSON.stringify(he.detail));
    }
    expect(lines.join('\n')).not.toContain('hf_wrongCCCC');
    const all =
      lines.join('\n') + s.hub.log.map((l) => l.url).join('\n') + s.store.everWritten.join('\n');
    expect(all).not.toContain(OAUTH_TOKEN);
    expect(all).not.toContain(ORG_TOKEN);
  });
});
