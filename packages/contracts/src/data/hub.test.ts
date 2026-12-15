// SPDX-License-Identifier: Apache-2.0
// C10: lớp giả cài đủ HubAuth và HubClient thì biên dịch được; thiếu phương thức thì tsc báo lỗi.
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { ErrorCodeOf } from '../infra/errors.ts';
import {
  HUB_CAPABILITIES,
  HUB_ERROR_CODES,
  HUB_OAUTH_SCOPES,
  HUB_TOKEN_MASK,
  type HubAuth,
  type HubClient,
  type HubErrorCode,
  type HubSession,
  type HubToken,
  type OAuthSession,
  type OAuthStartOptions,
  type OrgTokenSession,
  type PkceStore,
  type UploadRequest,
  type UploadResult,
} from './hub.ts';

const session: OrgTokenSession = {
  mode: 'org-token',
  username: 'alice',
  namespace: 'lab',
  orgs: [{ name: 'lab', sub: '0123456789abcdef01234567' }],
  scopes: [],
  capabilities: {
    granted: { 'repo.create': true, 'repo.write': true, 'jobs.write': false },
    missing: ['jobs.write'],
    source: 'whoami-v2',
  },
  expiresAtMs: null,
};

const oauthSession: OAuthSession = {
  mode: 'oauth',
  username: 'alice',
  namespace: 'alice',
  orgs: [],
  scopes: ['jobs'],
  capabilities: {
    granted: { 'repo.create': false, 'repo.write': false, 'jobs.write': true },
    missing: ['repo.create', 'repo.write'],
    source: 'oauth-scope',
  },
  expiresAtMs: 1,
};

/** Token bọc kín mẫu: chỉ reveal() trả token thật. */
function wrap(t: string): HubToken {
  return { reveal: () => t, toString: () => HUB_TOKEN_MASK, toJSON: () => HUB_TOKEN_MASK };
}

class FakeAuth implements HubAuth {
  beginOAuth(_o: OAuthStartOptions): Promise<string> {
    return Promise.resolve('https://huggingface.co/oauth/authorize');
  }
  hasOAuthCallback(url: string): boolean {
    return url.includes('code=');
  }
  completeOAuth(_u: string): Promise<OAuthSession> {
    return Promise.resolve(oauthSession);
  }
  useOrgToken(_t: string, _o: string): Promise<OrgTokenSession> {
    return Promise.resolve(session);
  }
  session(): HubSession | null {
    return null;
  }
  accessToken(): HubToken | null {
    return wrap('hf_secret');
  }
  fetch(_url: string, _init?: RequestInit): Promise<Response> {
    return Promise.resolve(new Response(null, { status: 204 }));
  }
  logout(): void {}
}

// @ts-expect-error thiếu logout()
class MissingLogout implements HubAuth {
  beginOAuth(_o: OAuthStartOptions): Promise<string> {
    return Promise.resolve('');
  }
  hasOAuthCallback(_url: string): boolean {
    return false;
  }
  completeOAuth(_u: string): Promise<OAuthSession> {
    return Promise.resolve(oauthSession);
  }
  useOrgToken(_t: string, _o: string): Promise<OrgTokenSession> {
    return Promise.resolve(session);
  }
  session(): HubSession | null {
    return null;
  }
  accessToken(): HubToken | null {
    return null;
  }
  fetch(_url: string): Promise<Response> {
    return Promise.resolve(new Response(null));
  }
}

class FakeClient implements HubClient {
  upload(r: UploadRequest): Promise<UploadResult> {
    return Promise.resolve({
      commits: [],
      uploadedFiles: 0,
      skippedFiles: r.files.length,
      retries: 0,
    });
  }
  download(): Promise<Blob> {
    return Promise.resolve(new Blob([]));
  }
}

describe('C10 hub', () => {
  it('lớp giả cài đủ HubAuth, HubClient', async () => {
    const auth = new FakeAuth();
    expect(auth.hasOAuthCallback('https://x/cb?code=1')).toBe(true);
    expect((await auth.useOrgToken('t', 'lab')).capabilities.missing).toEqual(['jobs.write']);
    const r = await new FakeClient().upload({
      repo: { type: 'dataset', name: 'lab/d' },
      files: [{ path: 'a', content: new Blob(['x']) }],
      commitMessage: 'm',
    });
    expect(r.skippedFiles).toBe(1);
    expect(MissingLogout).toBeTypeOf('function');
  });

  it('phiên không có trường token; union theo mode', () => {
    expectTypeOf<keyof HubSession>().toEqualTypeOf<
      'mode' | 'username' | 'namespace' | 'orgs' | 'scopes' | 'capabilities' | 'expiresAtMs'
    >();
    expectTypeOf<OrgTokenSession['capabilities']['source']>().toEqualTypeOf<'whoami-v2'>();
    expectTypeOf<OrgTokenSession['expiresAtMs']>().toEqualTypeOf<null>();
    expectTypeOf<OrgTokenSession['scopes']>().toEqualTypeOf<readonly []>();
    expectTypeOf<OAuthSession['capabilities']['source']>().toEqualTypeOf<'oauth-scope'>();
    // @ts-expect-error phiên org-token không có hạn
    const bad: OrgTokenSession = { ...session, expiresAtMs: 5 };
    expect(bad.mode).toBe('org-token');
  });

  it('HubToken che token khi in và khi JSON', () => {
    const t = new FakeAuth().accessToken();
    expect(String(t)).toBe(HUB_TOKEN_MASK);
    expect(`${String(t)}`).not.toContain('secret');
    expect(JSON.stringify({ t })).toBe(`{"t":"${HUB_TOKEN_MASK}"}`);
    expect(t?.reveal()).toBe('hf_secret');
  });

  it('PkceStore chỉ có get, set, remove', () => {
    expectTypeOf<keyof PkceStore>().toEqualTypeOf<'get' | 'set' | 'remove'>();
  });

  it('ba quyền và scope mặc định', () => {
    expect(HUB_CAPABILITIES).toEqual(['repo.create', 'repo.write', 'jobs.write']);
    expect(HUB_OAUTH_SCOPES).toContain('jobs');
  });

  it('mã lỗi hub đúng dạng hub.<tên> và không trùng', () => {
    expectTypeOf<HubErrorCode>().toExtend<ErrorCodeOf<'hub'>>();
    expect(new Set(HUB_ERROR_CODES).size).toBe(HUB_ERROR_CODES.length);
    for (const code of HUB_ERROR_CODES) expect(code).toMatch(/^hub\.[a-z_]+$/);
  });
});
