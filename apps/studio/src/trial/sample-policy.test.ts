// SPDX-License-Identifier: Apache-2.0
// Policy mẫu của bản dùng thử: RunController tải đúng file mẫu cùng origin qua `sampleFetch`, ra chữ ký SO-101;
// URL ngoài gốc giả bị từ chối, không gọi `fetch` thật. Tóm tắt info.json của dataset trong OPFS.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CacheLike, CacheStorageLike } from '@faibotic/policy/hub-model';
import { describe, expect, it } from 'vitest';
import { RunController, SO101_POLICY_NAMES } from '../run/run-store.ts';
import { summarizeInfo } from './opfs-info.ts';
import { SAMPLE_REPO, SAMPLE_REVISION, sampleFetch, sampleHubUrl } from './sample-policy.ts';

const TINY = join(import.meta.dirname, '../../../../tools/export-onnx/tiny');
const FILES: Record<string, Buffer> = {
  'model.onnx': readFileSync(join(TINY, 'tiny-act.onnx')),
  'model.policy.json': readFileSync(join(TINY, 'tiny-act.policy.json')),
};
const ORIGIN = 'https://faibotic.example';
const ASSETS = `${ORIGIN}/platform/app/demo/policy-mau`;

class MemCaches implements CacheStorageLike {
  readonly stores = new Map<string, Map<string, Response>>();
  open(name: string): Promise<CacheLike> {
    const m = this.stores.get(name) ?? new Map<string, Response>();
    this.stores.set(name, m);
    return Promise.resolve({
      match: (k: string) => Promise.resolve(m.get(k)?.clone()),
      put: async (k: string, r: Response) => {
        m.set(k, new Response(await r.arrayBuffer(), { headers: r.headers }));
      },
    });
  }
  keys(): Promise<string[]> {
    return Promise.resolve([...this.stores.keys()]);
  }
  delete(name: string): Promise<boolean> {
    return Promise.resolve(this.stores.delete(name));
  }
}

function setup() {
  const real: string[] = [];
  const get = (url: string): Promise<Response> => {
    real.push(url);
    const f = FILES[url.slice(ASSETS.length + 1)];
    return Promise.resolve(
      f ? new Response(new Uint8Array(f)) : new Response('x', { status: 404 }),
    );
  };
  const hubUrl = sampleHubUrl(ORIGIN, '/platform/app/');
  return { real, hubUrl, fetch: sampleFetch(hubUrl, ASSETS, get) };
}

describe('policy mẫu', () => {
  it('gốc giả cùng origin, dưới base', () => {
    expect(sampleHubUrl(ORIGIN, '/platform/app/')).toBe(`${ORIGIN}/platform/app/demo/hub`);
    expect(sampleHubUrl(ORIGIN, '/')).toBe(`${ORIGIN}/demo/hub`);
  });

  it('RunController tải policy mẫu chỉ từ file cùng origin, chữ ký SO-101', async () => {
    const s = setup();
    const run = new RunController({ fetch: s.fetch, caches: new MemCaches(), hubUrl: s.hubUrl });
    expect(await run.load(SAMPLE_REPO, 'main')).toBe(true);
    const st = run.getSnapshot();
    expect(st.phase).toBe('ready');
    expect(st.revision).toBe(SAMPLE_REVISION);
    expect(st.spec?.actionNames).toEqual(SO101_POLICY_NAMES);
    expect(s.real.length).toBeGreaterThan(0);
    for (const u of s.real) expect(u.startsWith(`${ASSETS}/`)).toBe(true);
  });

  it('URL ngoài gốc giả hoặc repo khác: từ chối, không gọi fetch thật', async () => {
    const s = setup();
    expect((await s.fetch('https://huggingface.co/api/whoami-v2')).status).toBe(403);
    expect((await s.fetch(`${s.hubUrl}/api/models/lab/khac/revision/main`)).status).toBe(404);
    expect(
      (await s.fetch(`${s.hubUrl}/${SAMPLE_REPO}/resolve/${SAMPLE_REVISION}/../../x`)).status,
    ).toBe(404);
    expect(s.real).toEqual([]);
  });
});

describe('info.json', () => {
  it('tóm tắt đúng trường, sai dạng thì null', () => {
    expect(
      summarizeInfo({ robot_type: 'so101_follower', total_episodes: 2, total_frames: 90, fps: 30 }),
    ).toEqual({ robotType: 'so101_follower', episodes: 2, frames: 90, fps: 30 });
    expect(summarizeInfo({ total_episodes: '2' })).toBeNull();
    expect(summarizeInfo(null)).toBeNull();
  });
});
