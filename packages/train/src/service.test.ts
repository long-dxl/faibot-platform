// SPDX-License-Identifier: Apache-2.0
// T4.7 (hợp đồng TrainService với API giả), T4.6 (hai chế độ đăng nhập, 402/403/thiếu quyền),
// T4.4 (token không nằm trong storage, log, lỗi, lệnh hay biến môi trường của job).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HubAuth, TrainLogLine, TrainSpec } from '@faibotic/contracts';
import { HubError, createHubAuth, type HubAuthOptions } from '@faibotic/hub';
import { FAKE_HUB_URL, FakeHub } from '@faibotic/hub/testing';
import { TrainError } from './errors.ts';
import { BOOTSTRAP_PY, TRAIN_IMAGE, type TrainJobBody } from './job-spec.ts';
import { TRAIN_JOB_ENTRY, TRAIN_JOB_FILES } from './manifest.gen.ts';
import { createTrainService } from './service.ts';
import { FakeJobs } from './testing/fake-jobs.ts';

const OAUTH_TOKEN = 'hf_oauthAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const ORG_TOKEN = 'hf_orgBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const REDIRECT = 'http://localhost:5173/oauth/callback';
const SCRIPTS = {
  type: 'model' as const,
  repo: 'Faibotic/train-job',
  revision: '0123456789abcdef0123456789abcdef01234567',
};

function spec(over: Partial<TrainSpec> = {}): TrainSpec {
  return {
    policy: 'act',
    dataset: 'alice/synth',
    outputRepo: 'alice/act-synth',
    steps: 200,
    batchSize: 8,
    flavor: 't4-small',
    timeoutSeconds: 2400,
    ...over,
  };
}

interface World {
  hub: FakeHub;
  jobs: FakeJobs;
  auth: HubAuth;
  clock: { t: number };
}

function world(): World {
  const hub = new FakeHub();
  const jobs = new FakeJobs(FAKE_HUB_URL, hub.fetch);
  const clock = { t: 1_000_000 };
  const store = new Map<string, string>();
  const opts: HubAuthOptions = {
    clientId: 'client-123',
    pkceStore: {
      get: (k) => store.get(k) ?? null,
      set: (k, v) => void store.set(k, v),
      remove: (k) => void store.delete(k),
    },
    hubUrl: FAKE_HUB_URL,
    fetch: jobs.fetch,
    now: () => clock.t,
  };
  return { hub, jobs, auth: createHubAuth(opts), clock };
}

async function oauth(
  w: World,
  scopes = ['openid', 'profile', 'contribute-repos', 'jobs'],
): Promise<void> {
  w.hub.addToken(OAUTH_TOKEN, { user: 'alice', role: 'oauth', scopes });
  const url = await w.auth.beginOAuth({ redirectUrl: REDIRECT });
  await w.auth.completeOAuth(w.hub.approve(url, OAUTH_TOKEN));
  w.jobs.grant(OAUTH_TOKEN, 'alice');
}

async function orgToken(w: World): Promise<void> {
  w.hub.addOrg('lab', ['alice']);
  w.hub.addToken(ORG_TOKEN, {
    user: 'alice',
    role: 'fineGrained',
    scoped: [{ org: 'lab', permissions: ['repo.content.read', 'repo.write', 'job.write'] }],
  });
  await w.auth.useOrgToken(ORG_TOKEN, 'lab');
  w.jobs.grant(ORG_TOKEN, 'lab');
}

function service(w: World) {
  return createTrainService({
    auth: w.auth,
    scripts: SCRIPTS,
    hubUrl: FAKE_HUB_URL,
    now: () => w.clock.t,
    logIdleMs: 30,
    logFollowIdleMs: 200,
    logReconnectMs: 1,
  });
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e instanceof HubError || e instanceof TrainError).toBe(true);
    const err = e as HubError | TrainError;
    expect(err.message).not.toMatch(/hf_[A-Za-z0-9]{8,}/);
    expect(JSON.stringify(err.detail)).not.toMatch(/hf_[A-Za-z0-9]{8,}/);
    return err.code;
  }
  throw new Error('không ném lỗi');
}

describe('T4.7 TrainService với API giả', () => {
  it('tạo, trạng thái, liệt kê, log, huỷ', async () => {
    const w = world();
    await oauth(w);
    const s = service(w);
    const job = await s.create(spec());
    expect(job).toMatchObject({
      namespace: 'alice',
      stage: 'SCHEDULING',
      flavor: 't4-small',
      timeoutSeconds: 2400,
      outputRepo: 'alice/act-synth',
    });
    expect(job.url).toBe(`https://huggingface.co/jobs/alice/${job.id}`);

    w.jobs.setStage(job.id, 'RUNNING');
    expect((await s.status(job.id)).stage).toBe('RUNNING');
    expect((await s.list()).map((j) => j.id)).toEqual([job.id]);

    w.jobs.appendLog(
      job.id,
      '===== Job started at 2026-11-21 =====',
      'FAIBOTIC lerobot_version=0.6.1',
      'INFO step:20 smpl:160 ep:0 epch:0.01 loss:6.512 grdn:120.1 lr:1.0e-05',
    );
    const lines: TrainLogLine[] = [];
    await s.logs(job.id, (l) => lines.push(l));
    expect(lines.map((l) => l.text)).toEqual([
      'FAIBOTIC lerobot_version=0.6.1',
      'INFO step:20 smpl:160 ep:0 epch:0.01 loss:6.512 grdn:120.1 lr:1.0e-05',
    ]);
    expect(lines[1]).toMatchObject({ step: 20, loss: 6.512 });

    await s.cancel(job.id);
    expect((await s.status(job.id)).stage).toBe('CANCELED');
    await s.cancel(job.id); // đã kết thúc: không lỗi, không gọi cancel lần nữa
    expect(w.jobs.requests.filter((r) => r.path.endsWith('/cancel'))).toHaveLength(1);
  });

  it('log theo dõi tới khi job kết thúc, nối lại không lặp dòng', async () => {
    const w = world();
    await oauth(w);
    const s = service(w);
    const job = await s.create(spec());
    w.jobs.setStage(job.id, 'RUNNING');
    w.jobs.appendLog(job.id, 'a');
    const lines: string[] = [];
    const done = s.logs(job.id, (l) => lines.push(l.text), { follow: true });
    await new Promise((r) => setTimeout(r, 20));
    w.jobs.appendLog(job.id, 'b');
    // Luồng im lặng quá logFollowIdleMs: dịch vụ nối lại, Hub phát lại từ đầu.
    await new Promise((r) => setTimeout(r, 300));
    w.jobs.appendLog(
      job.id,
      'FAIBOTIC_ERROR train.dataset_version dataset có codebase_version=v2.1',
    );
    w.jobs.setStage(job.id, 'ERROR', 'Job failed');
    await done;
    expect(lines).toEqual([
      'a',
      'b',
      'FAIBOTIC_ERROR train.dataset_version dataset có codebase_version=v2.1',
    ]);
    expect((await s.status(job.id)).message).toBe('Job failed');
  });

  it('dòng FAIBOTIC_ERROR mang mã lỗi train', async () => {
    const w = world();
    await oauth(w);
    const s = service(w);
    const job = await s.create(spec());
    w.jobs.appendLog(job.id, 'FAIBOTIC_ERROR train.lerobot_version LeRobot trong job là 0.5.0');
    w.jobs.setStage(job.id, 'ERROR');
    const lines: TrainLogLine[] = [];
    await s.logs(job.id, (l) => lines.push(l), { follow: true });
    expect(lines[0]?.error).toBe('train.lerobot_version');
  });

  it('từ chối tạo job không có timeout, timeout 0, lẻ hoặc vượt trần; không gọi Hub', async () => {
    const w = world();
    await oauth(w);
    const s = service(w);
    const { timeoutSeconds: _omit, ...noTimeout } = spec();
    for (const bad of [
      noTimeout as TrainSpec,
      spec({ timeoutSeconds: 0 }),
      spec({ timeoutSeconds: 12.5 }),
      spec({ timeoutSeconds: Number.NaN }),
      spec({ timeoutSeconds: 86_401 }),
    ]) {
      expect(await codeOf(s.create(bad))).toBe('train.timeout_required');
    }
    expect(w.jobs.requests).toEqual([]);
  });

  it('ước chi phí = giá flavor × timeout, đọc từ jobs/hardware', async () => {
    const w = world();
    await oauth(w);
    const s = service(w);
    const t4 = await s.estimateCost('t4-small', 2400);
    expect(t4.costPerMinuteUsd).toBe(0.006667);
    expect(t4.maxCostUsd).toBeCloseTo(0.006667 * 40, 10);
    expect((await s.estimateCost('a10g-small', 2400)).maxCostUsd).toBeCloseTo(0.66668, 5);
    expect((await s.hardware()).map((h) => [h.name, h.accelerator])).toEqual([
      ['cpu-basic', null],
      ['t4-small', 'T4'],
      ['a10g-small', 'A10G'],
    ]);
    expect(await codeOf(s.estimateCost('h100x8', 60))).toBe('train.unknown_flavor');
    expect(await codeOf(s.create(spec({ flavor: 'h100x8' })))).toBe('train.unknown_flavor');
    expect(await codeOf(s.estimateCost('t4-small', 0))).toBe('train.timeout_required');
  });

  it('kiểm tham số trước khi gọi Hub', async () => {
    const w = world();
    await oauth(w);
    const s = service(w);
    const cases: [Partial<TrainSpec>, string][] = [
      [{ dataset: 'không-có-gạch' }, 'dataset'],
      [{ outputRepo: '../x/y' }, 'outputRepo'],
      [{ steps: 0 }, 'steps'],
      [{ batchSize: 1.5 }, 'batchSize'],
      [{ datasetRevision: 'main/../x' }, 'datasetRevision'],
      [{ seed: -1 }, 'seed'],
      [{ policy: 'smolvla' as 'act' }, 'policy'],
    ];
    for (const [over, field] of cases) {
      try {
        await s.create(spec(over));
        throw new Error('không ném');
      } catch (e) {
        expect(e).toBeInstanceOf(TrainError);
        expect((e as TrainError).code).toBe('train.invalid_spec');
        expect((e as TrainError).detail.field).toBe(field);
      }
    }
    expect(w.jobs.requests.filter((r) => r.method === 'POST')).toEqual([]);
  });

  it('job không tồn tại: train.job_not_found; chưa đăng nhập: hub.not_signed_in', async () => {
    const w = world();
    const s = service(w);
    expect(await codeOf(s.status('abc'))).toBe('hub.not_signed_in');
    await oauth(w);
    expect(await codeOf(s.status('ffffffffffffffffffffffff'))).toBe('train.job_not_found');
    expect(await codeOf(s.status('../../etc'))).toBe('train.job_not_found');
  });

  it('thân yêu cầu: image ghim digest, volumes ghim commit chỉ-đọc, lệnh khởi động kiểm SHA-256', async () => {
    const w = world();
    await oauth(w);
    const job = await service(w).create(spec({ seed: 7, datasetRevision: 'abc123' }));
    const body = w.jobs.jobs.get(job.id)?.body as unknown as TrainJobBody;
    expect(body.dockerImage).toBe(TRAIN_IMAGE);
    expect(body.dockerImage).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(body.command).toEqual(['python', '-c', BOOTSTRAP_PY]);
    expect(body.timeoutSeconds).toBe(2400);
    expect(body.volumes).toEqual([
      {
        type: 'model',
        source: 'Faibotic/train-job',
        mountPath: '/faibotic',
        revision: SCRIPTS.revision,
        readOnly: true,
      },
    ]);
    expect(JSON.parse(body.environment.FAIBOTIC_SCRIPTS_SHA256 ?? '{}')).toEqual(TRAIN_JOB_FILES);
    expect(body.environment).toMatchObject({
      FAIBOTIC_ENTRY: TRAIN_JOB_ENTRY,
      FAIBOTIC_DATASET: 'alice/synth',
      FAIBOTIC_DATASET_REVISION: 'abc123',
      FAIBOTIC_SEED: '7',
      FAIBOTIC_STEPS: '200',
      FAIBOTIC_EXPORT_ONNX: '1',
    });
    expect(body.labels).toEqual({ name: 'faibotic-train', lerobot: 'true' });
  });

  it('repo kịch bản phải ghim mã commit đầy đủ', () => {
    const w = world();
    expect(() =>
      createTrainService({ auth: w.auth, scripts: { ...SCRIPTS, revision: 'main' } }),
    ).toThrow(/40 hex/);
  });
});

describe('T4.6 hai chế độ đăng nhập', () => {
  it('OAuth: tạo job dưới namespace cá nhân', async () => {
    const w = world();
    await oauth(w);
    w.jobs.grant(OAUTH_TOKEN, 'alice');
    const job = await service(w).create(spec());
    expect(job.namespace).toBe('alice');
    expect(w.jobs.requests.find((r) => r.method === 'POST')?.path).toBe('/api/jobs/alice');
  });

  it('token fine-grained của tổ chức: tạo job dưới tổ chức', async () => {
    const w = world();
    await orgToken(w);
    w.jobs.grant(ORG_TOKEN, 'lab');
    const job = await service(w).create(spec({ outputRepo: 'lab/act-synth' }));
    expect(job.namespace).toBe('lab');
    expect(w.jobs.requests.find((r) => r.method === 'POST')?.path).toBe('/api/jobs/lab');
  });

  it('hết credit (402) → hub.payment_required; sai namespace (403) → hub.forbidden_namespace', async () => {
    const w = world();
    await oauth(w);
    w.jobs.grant(OAUTH_TOKEN, 'alice', 402);
    expect(await codeOf(service(w).create(spec()))).toBe('hub.payment_required');
    const w2 = world();
    await oauth(w2);
    w2.jobs.grant(OAUTH_TOKEN, 'alice', 403);
    expect(await codeOf(service(w2).create(spec()))).toBe('hub.forbidden_namespace');
  });

  it('outputRepo ngoài namespace của phiên: từ chối trước khi gọi Hub', async () => {
    const w = world();
    await oauth(w);
    try {
      await service(w).create(spec({ outputRepo: 'lab/act' }));
      throw new Error('không ném');
    } catch (e) {
      expect((e as TrainError).code).toBe('train.namespace_mismatch');
      expect((e as TrainError).detail).toMatchObject({ namespace: 'alice', mode: 'oauth' });
    }
    expect(w.jobs.requests.filter((r) => r.method === 'POST')).toEqual([]);
  });

  it('OAuth thiếu scope jobs → hub.missing_permission chỉ đúng quyền thiếu', async () => {
    const w = world();
    await oauth(w, ['openid', 'profile', 'contribute-repos']);
    try {
      await service(w).create(spec());
      throw new Error('không ném');
    } catch (e) {
      expect((e as HubError).code).toBe('hub.missing_permission');
      expect((e as HubError).detail.missing).toBe('jobs.write');
    }
  });

  it('token OAuth hết hạn trước mốc timeout → train.token_expires_too_soon', async () => {
    const w = world();
    await oauth(w); // hạn 8 giờ
    expect(await codeOf(service(w).create(spec({ timeoutSeconds: 8 * 3600 })))).toBe(
      'train.token_expires_too_soon',
    );
    w.jobs.grant(OAUTH_TOKEN, 'alice');
    await expect(service(w).create(spec({ timeoutSeconds: 7 * 3600 }))).resolves.toBeTruthy();
  });

  it('token sai hoặc thu hồi (401) → hub.unauthorized', async () => {
    const w = world();
    await oauth(w);
    w.jobs.failWith = 401;
    expect(await codeOf(service(w).create(spec()))).toBe('hub.unauthorized');
  });
});

describe('T4.4 token không rò', () => {
  const storageWrites: string[] = [];
  const logged: string[] = [];

  beforeEach(() => {
    storageWrites.length = 0;
    logged.length = 0;
    const fakeStorage = {
      setItem: (k: string, v: string) => storageWrites.push(`${k}=${v}`),
      getItem: () => null,
      removeItem: () => undefined,
      clear: () => undefined,
      key: () => null,
      length: 0,
    };
    vi.stubGlobal('localStorage', fakeStorage);
    vi.stubGlobal('sessionStorage', fakeStorage);
    vi.stubGlobal('indexedDB', {
      open: (name: string) => {
        storageWrites.push(`indexedDB:${name}`);
        throw new Error('không được dùng IndexedDB');
      },
    });
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
        logged.push(a.map(String).join(' '));
      });
    }
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    ['oauth', OAUTH_TOKEN],
    ['org-token', ORG_TOKEN],
  ])('%s: token chỉ nằm trong header và secrets của job', async (mode, token) => {
    const w = world();
    if (mode === 'oauth') await oauth(w);
    else await orgToken(w);
    const ns = mode === 'oauth' ? 'alice' : 'lab';
    w.jobs.grant(token, ns);
    const s = service(w);
    const job = await s.create(spec({ outputRepo: `${ns}/act` }));
    const body = w.jobs.jobs.get(job.id)?.body as unknown as TrainJobBody;
    expect(body.secrets).toEqual({ HF_TOKEN: token });
    const { secrets: _s, ...rest } = body;
    expect(JSON.stringify(rest)).not.toContain(token);

    w.jobs.appendLog(job.id, `lỡ in token ${token} ra log`);
    w.jobs.setStage(job.id, 'ERROR');
    const lines: string[] = [];
    await s.logs(job.id, (l) => lines.push(l.text));
    expect(lines.join('\n')).not.toContain(token);
    expect(lines.join('\n')).toContain('hf_***');

    expect(JSON.stringify(await s.status(job.id))).not.toContain(token);
    expect(JSON.stringify(await s.list())).not.toContain(token);
    w.jobs.failWith = 500;
    expect(await codeOf(s.status(job.id))).toBe('hub.network');

    expect(storageWrites).toEqual([]);
    expect(logged.join('\n')).not.toContain(token);
  });
});
