// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { HubAuth, UploadFile } from '@faibotic/contracts';
import { createHubAuth } from '@faibotic/hub';
import { FAKE_HUB_URL, FakeHub } from '@faibotic/hub/testing';
import { hubUploader, readVisibility, uploadPct } from './upload.ts';

const TOKEN = `hf_unit${'Q'.repeat(32)}`;

async function signedIn(): Promise<{ hub: FakeHub; auth: HubAuth }> {
  const hub = new FakeHub();
  hub.addOrg('lab', ['alice']);
  hub.addToken(TOKEN, {
    user: 'alice',
    role: 'fineGrained',
    scoped: [{ org: 'lab', permissions: ['repo.write', 'job.write'] }],
  });
  const auth = createHubAuth({
    clientId: '',
    pkceStore: { get: () => null, set: () => undefined, remove: () => undefined },
    hubUrl: FAKE_HUB_URL,
    fetch: hub.fetch,
  });
  await auth.useOrgToken(TOKEN, 'lab');
  return { hub, auth };
}

describe('uploadPct', () => {
  it('theo byte, chưa xong thì tối đa 99, xong là 100', () => {
    const p = { filesDone: 0, filesTotal: 2, retries: 0 };
    expect(uploadPct({ ...p, phase: 'checking', bytesDone: 0, bytesTotal: 0 })).toBe(0);
    expect(uploadPct({ ...p, phase: 'uploading', bytesDone: 50, bytesTotal: 200 })).toBe(25);
    expect(uploadPct({ ...p, phase: 'committing', bytesDone: 200, bytesTotal: 200 })).toBe(99);
    expect(uploadPct({ ...p, phase: 'done', bytesDone: 0, bytesTotal: 0 })).toBe(100);
  });
});

describe('hubUploader', () => {
  it('gửi lên repo dataset riêng tư trùng tên, đúng từng byte; lần hai không gửi lại', async () => {
    const { hub, auth } = await signedIn();
    const big = new Uint8Array(5000).map((_, i) => i % 251);
    const files: UploadFile[] = [
      { path: 'meta/info.json', content: new Blob(['{"codebase_version":"v3.0"}']) },
      { path: 'data/chunk-000/file-000.parquet', content: new Blob([big]) },
    ];
    const pcts: number[] = [];
    const up = hubUploader(auth, { hubUrl: FAKE_HUB_URL, fetch: hub.fetch });
    await up('lab/gap-khoi', files, (p) => pcts.push(p));
    expect(hub.file('dataset', 'lab/gap-khoi', 'data/chunk-000/file-000.parquet')).toEqual(big);
    expect(new TextDecoder().decode(hub.file('dataset', 'lab/gap-khoi', 'meta/info.json'))).toBe(
      '{"codebase_version":"v3.0"}',
    );
    expect(pcts.at(-1)).toBe(100);
    const commits = hub.commitCount('dataset', 'lab/gap-khoi');
    await up('lab/gap-khoi', files, () => undefined);
    expect(hub.commitCount('dataset', 'lab/gap-khoi')).toBe(commits);
  });

  it('namespace không được quyền: lỗi có mã hub.*', async () => {
    const { hub, auth } = await signedIn();
    const up = hubUploader(auth, { hubUrl: FAKE_HUB_URL, fetch: hub.fetch });
    const err: unknown = await up(
      'nguoi-khac/ds',
      [{ path: 'meta/info.json', content: new Blob(['{}']) }],
      () => undefined,
    ).catch((e: unknown) => e);
    expect((err as { code?: string }).code).toMatch(/^hub\./);
  });
});

describe('readVisibility', () => {
  const authWith = (fetch: (url: string) => Promise<Response>, seen: string[] = []) =>
    ({
      fetch: (url: string) => {
        seen.push(url);
        return fetch(url);
      },
    }) as unknown as HubAuth;

  it('đọc trường private của repo đã có (không đổi gì trên Hub); lỗi hay trả lời lạ thì null', async () => {
    const seen: string[] = [];
    const json = (body: unknown, status = 200) =>
      Promise.resolve(new Response(JSON.stringify(body), { status }));
    expect(
      await readVisibility(
        authWith(() => json({ private: true }), seen),
        'lab/a',
        'https://h',
      ),
    ).toBe('private');
    expect(seen).toEqual(['https://h/api/datasets/lab/a']);
    expect(
      await readVisibility(
        authWith(() => json({ private: false })),
        'lab/a',
      ),
    ).toBe('public');
    expect(
      await readVisibility(
        authWith(() => json({ error: 'x' }, 404)),
        'lab/a',
      ),
    ).toBeNull();
    expect(
      await readVisibility(
        authWith(() => json({})),
        'lab/a',
      ),
    ).toBeNull();
    expect(
      await readVisibility(
        authWith(() => Promise.reject(new TypeError('mạng'))),
        'lab/a',
      ),
    ).toBeNull();
  });
});
