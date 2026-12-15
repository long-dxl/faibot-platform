// SPDX-License-Identifier: Apache-2.0
// Job train thử thật trên HF Jobs: ACT 200 bước trên dataset tổng hợp, `cpu-basic`, timeout 2400 s, không ONNX.
// Mặc định chỉ in kế hoạch và thân yêu cầu (token che), không gọi mạng. Gửi thật chỉ khi có `--yes`.
//
//   HF_TOKEN=... node tools/train-job/submit-real.ts <namespace>          # dry-run
//   HF_TOKEN=... node tools/train-job/submit-real.ts <namespace> --yes    # chạy thật
//
// Token chỉ đọc từ biến môi trường `HF_TOKEN`; không ghi ra đĩa, không vào argv của tiến trình con, mọi dòng
// in ra đều qua bộ che. Tiến trình con (`hf`, `build.sh`) nhận token qua biến môi trường kế thừa.
// Cần: Node 26, `hf` (huggingface_hub) và python có lerobot==0.6.1 (`COMPAT_PYTHON`) cho bước tạo dataset.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildTrainJobBody, type TrainJobBody } from '../../packages/train/src/job-spec.ts';
import { TRAIN_JOB_FILES } from '../../packages/train/src/manifest.gen.ts';

/** `TrainSpec` (C12), lấy qua chữ ký để thư mục này không cần phụ thuộc `@faibotic/contracts`. */
type TrainSpec = Parameters<typeof buildTrainJobBody>[0]['spec'];

const HUB = 'https://huggingface.co';
const ROOT = join(import.meta.dirname, '..', '..');
/** Giá `cpu-basic` tra ngày 21/11/2026 tại https://huggingface.co/docs/hub/jobs-pricing. */
const CPU_BASIC_USD_PER_HOUR = 0.01;
/** Trần mặc định khi chạy `cpu-basic` không có `--max-cost-usd` (ngưỡng tạm). Flavor khác bắt buộc nêu trần. */
const CPU_BASIC_DEFAULT_CAP_USD = 0.05;
/** Trần cao nhất script nhận: một job thử dưới 1 USD. */
const MAX_CAP_USD = 1;
const PLACEHOLDER_COMMIT = '0'.repeat(40);
const NS = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export interface Options {
  readonly namespace: string;
  readonly yes: boolean;
  readonly datasetRepo: string;
  readonly scriptsRepo: string;
  readonly outputRepo: string;
  readonly flavor: string;
  readonly timeoutSeconds: number;
  /** Trần chi phí (USD) người chạy chấp nhận; `null` khi không nêu. */
  readonly maxCostUsd: number | null;
  readonly steps: number;
  readonly batchSize: number;
  readonly episodes: number;
  readonly workdir: string | null;
}

/** Đọc tham số dòng lệnh. Ném `Error` khi sai. */
export function parseArgs(argv: readonly string[]): Options {
  let ns: string | null = null;
  let yes = false;
  const kv = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--yes') yes = true;
    else if (a === '--dry-run') yes = false;
    else if (a.startsWith('--')) {
      const v = argv[++i];
      if (v === undefined) throw new Error(`thiếu giá trị cho ${a}`);
      kv.set(a.slice(2), v);
    } else if (ns === null) ns = a;
    else throw new Error(`tham số thừa: ${a}`);
  }
  if (ns === null || !NS.test(ns)) throw new Error('cần namespace HF hợp lệ làm tham số đầu');
  const int = (k: string, d: number, max: number): number => {
    const v = kv.has(k) ? Number(kv.get(k)) : d;
    if (!Number.isInteger(v) || v < 1 || v > max)
      throw new Error(`--${k} phải là số nguyên 1..${max}`);
    return v;
  };
  const known = [
    'dataset',
    'scripts',
    'output',
    'flavor',
    'timeout',
    'max-cost-usd',
    'steps',
    'batch-size',
    'episodes',
    'workdir',
  ];
  for (const k of kv.keys()) if (!known.includes(k)) throw new Error(`không biết --${k}`);
  let cap: number | null = null;
  if (kv.has('max-cost-usd')) {
    const raw = kv.get('max-cost-usd') ?? '';
    cap = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN;
    if (!(cap > 0 && cap <= MAX_CAP_USD))
      throw new Error(`--max-cost-usd phải là số dương, tối đa ${MAX_CAP_USD}`);
  }
  return {
    namespace: ns,
    yes,
    datasetRepo: kv.get('dataset') ?? `${ns}/faibotic-synth-so101-test`,
    scriptsRepo: kv.get('scripts') ?? `${ns}/faibotic-train-job-test`,
    outputRepo: kv.get('output') ?? `${ns}/faibotic-act-synth-test`,
    flavor: kv.get('flavor') ?? 'cpu-basic',
    timeoutSeconds: int('timeout', 2400, 86_400),
    maxCostUsd: cap,
    steps: int('steps', 200, 100_000),
    batchSize: int('batch-size', 8, 1024),
    episodes: int('episodes', 3, 100),
    workdir: kv.get('workdir') ?? null,
  };
}

/** Thay mọi lần xuất hiện của token và mọi chuỗi dạng `hf_…` bằng `***`. */
export function masker(token: string): (s: string) => string {
  return (s) => {
    let out = token.length > 0 ? s.split(token).join('***') : s;
    out = out.replace(/hf_[A-Za-z0-9]{8,}/g, 'hf_***');
    return out;
  };
}

/** Thân yêu cầu với token đã che, để in. */
export function maskedBody(body: TrainJobBody): unknown {
  return { ...body, secrets: { HF_TOKEN: '***' } };
}

export function trainSpec(o: Options, datasetRevision: string): TrainSpec {
  return {
    policy: 'act',
    dataset: o.datasetRepo,
    datasetRevision,
    outputRepo: o.outputRepo,
    steps: o.steps,
    batchSize: o.batchSize,
    flavor: o.flavor,
    timeoutSeconds: o.timeoutSeconds,
    seed: 1,
    exportOnnx: false,
  };
}

/** Chi phí trần (USD) với giá `cpu-basic`; flavor khác thì `null` (tra `GET /api/jobs/hardware`). */
export function maxCostUsd(o: Options): number | null {
  return o.flavor === 'cpu-basic' ? (CPU_BASIC_USD_PER_HOUR * o.timeoutSeconds) / 3600 : null;
}

/**
 * Trần chi phí áp cho lần chạy thật. Flavor khác `cpu-basic` mà không có `--max-cost-usd` thì từ chối (trả chuỗi
 * lý do); `cpu-basic` không nêu trần thì dùng trần mặc định.
 */
export function costCap(o: Options): number | string {
  if (o.maxCostUsd !== null) return o.maxCostUsd;
  if (o.flavor === 'cpu-basic') return CPU_BASIC_DEFAULT_CAP_USD;
  return `flavor ${o.flavor} cần --max-cost-usd (trần chi phí USD); không tạo job khi chưa có trần`;
}

/** Một dòng của `GET /api/jobs/hardware`. */
interface HardwareRow {
  readonly name?: unknown;
  readonly unitCostUSD?: unknown;
  readonly unitLabel?: unknown;
}

/** Ước chi phí trần (USD) từ bảng giá `GET /api/jobs/hardware`; không tính được thì trả chuỗi lý do. */
export function estimateFromHardware(rows: unknown, o: Options): number | string {
  if (!Array.isArray(rows)) return 'jobs/hardware không phải mảng';
  const h = (rows as HardwareRow[]).find((r) => r.name === o.flavor);
  if (h === undefined) return `không có flavor ${o.flavor} trong jobs/hardware`;
  if (typeof h.unitCostUSD !== 'number' || !(h.unitCostUSD >= 0))
    return `giá của ${o.flavor} không đọc được`;
  // Chỉ tin giá ghi rõ theo phút; Hub không ghi đơn vị (hoặc ghi đơn vị khác) thì không đoán, từ chối tạo job.
  if (h.unitLabel === undefined) return `giá của ${o.flavor} không ghi đơn vị (unitLabel)`;
  if (h.unitLabel !== 'minute')
    return `giá của ${o.flavor} tính theo ${JSON.stringify(h.unitLabel)}, không phải phút`;
  return (h.unitCostUSD * o.timeoutSeconds) / 60;
}

/** SHA-256 các file kịch bản tại máy so với `manifest.gen.ts`; trả danh sách file lệch. */
export function manifestMismatch(root = ROOT): string[] {
  const bad: string[] = [];
  for (const [p, want] of Object.entries(TRAIN_JOB_FILES)) {
    const got = createHash('sha256')
      .update(readFileSync(join(root, p)))
      .digest('hex');
    if (got !== want) bad.push(p);
  }
  return bad;
}

export function planLines(o: Options): string[] {
  const cost = maxCostUsd(o);
  return [
    `Kế hoạch (namespace ${o.namespace}):`,
    `  0. Kiểm miễn phí: token (whoami), quyền trên namespace, giá jobs/hardware so với trần chi phí, SHA-256 kịch bản, lerobot 0.6.1 tại máy.`,
    `  a. Tạo dataset tổng hợp ${o.episodes} episode tại máy (tools/compat/synth/build.sh). Không tốn phí.`,
    `  b. [GHI LÊN HUB] Tạo repo dataset RIÊNG TƯ ${o.datasetRepo}, kiểm private=true, upload; ghim commit.`,
    `  c. [GHI LÊN HUB, CÔNG KHAI] Tạo repo model ${o.scriptsRepo} (chỉ chứa ${Object.keys(TRAIN_JOB_FILES).join(', ')}),`,
    `     upload, lấy commit 40 hex, tải lại không token và so SHA-256.`,
    `  d. Dựng thân yêu cầu bằng buildTrainJobBody (packages/train).`,
    `  e. [TỐN PHÍ] POST ${HUB}/api/jobs/${o.namespace}: ${o.flavor}, timeout ${o.timeoutSeconds} s` +
      (cost === null ? ', giá: tra GET /api/jobs/hardware.' : `, trần ${cost.toFixed(4)} USD.`),
    `  f. In job id, URL theo dõi, lệnh xem log và lệnh huỷ.`,
    `  g. In lệnh dọn dẹp (xoá ba repo thử). Job tự tạo repo kết quả riêng tư ${o.outputRepo}.`,
  ];
}

export function cleanupLines(o: Options, jobId: string | null): string[] {
  return [
    'Dọn dẹp sau khi xem kết quả (token lấy từ HF_TOKEN):',
    ...(jobId === null
      ? []
      : [`  hf jobs cancel ${jobId} --namespace ${o.namespace}   # nếu job còn chạy`]),
    `  hf repos delete ${o.datasetRepo} --repo-type dataset --yes`,
    `  hf repos delete ${o.scriptsRepo} --repo-type model --yes`,
    `  hf repos delete ${o.outputRepo} --repo-type model --yes --missing-ok`,
    '  Kiểm https://huggingface.co/settings/jobs không còn job đang chạy.',
  ];
}

/** Phần phụ thuộc bên ngoài; test thay bằng bản giả. */
export interface Deps {
  readonly fetch: typeof fetch;
  /** Chạy lệnh; argv không bao giờ chứa token. Trả mã thoát và đầu ra gộp. */
  readonly run: (
    cmd: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ) => { code: number; out: string };
  readonly log: (line: string) => void;
}

const realDeps: Deps = {
  fetch: (...a) => fetch(...a),
  run: (cmd, args, env) => {
    const r = spawnSync(cmd, [...args], { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return {
      code: r.status ?? 1,
      out: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? String(r.error) : ''}`,
    };
  },
  log: (line) => process.stdout.write(`${line}\n`),
};

class StepError extends Error {}

/** Chạy toàn bộ. Trả mã thoát. */
export async function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  deps: Deps = realDeps,
): Promise<number> {
  const token = env['HF_TOKEN'] ?? '';
  const mask = masker(token);
  const log = (s: string): void => deps.log(mask(s));
  let o: Options;
  try {
    o = parseArgs(argv);
  } catch (e) {
    log(`Lỗi: ${(e as Error).message}`);
    return 2;
  }
  if (token.length === 0) {
    log('Lỗi: chưa đặt HF_TOKEN.');
    return 2;
  }
  for (const l of planLines(o)) log(l);
  const cap = costCap(o);
  if (o.yes && typeof cap === 'string') {
    log(`Lỗi: ${cap}.`);
    return 2;
  }
  const bad = manifestMismatch();
  if (bad.length > 0) {
    log(
      `Lỗi: SHA-256 kịch bản lệch manifest: ${bad.join(', ')}. Chạy node tools/train-job/manifest.mjs.`,
    );
    return 1;
  }
  log('Kiểm tại máy: SHA-256 kịch bản khớp manifest.gen.ts.');

  if (!o.yes) {
    const body = buildTrainJobBody({
      spec: trainSpec(o, PLACEHOLDER_COMMIT),
      scripts: { type: 'model', repo: o.scriptsRepo, revision: PLACEHOLDER_COMMIT },
      token,
    });
    log('');
    log(`DRY-RUN: không gọi mạng. Commit dataset và kịch bản là chỗ giữ (${PLACEHOLDER_COMMIT}).`);
    log('Thân yêu cầu POST (token che):');
    for (const l of JSON.stringify(maskedBody(body), null, 2).split('\n')) log(l);
    log('');
    for (const l of cleanupLines(o, null)) log(l);
    log('Chạy thật: thêm --yes.');
    return 0;
  }

  const childEnv: NodeJS.ProcessEnv = { ...env, HF_HUB_DISABLE_TELEMETRY: '1' };
  const auth = { authorization: `Bearer ${token}` };
  const api = async (path: string, init: RequestInit = {}): Promise<unknown> => {
    const res = await deps.fetch(`${HUB}${path}`, {
      ...init,
      headers: { ...auth, ...(init.headers ?? {}) },
    });
    const text = await res.text();
    if (!res.ok)
      throw new StepError(
        `${init.method ?? 'GET'} ${path}: HTTP ${res.status} ${text.slice(0, 300)}`,
      );
    return text.length > 0 ? JSON.parse(text) : null;
  };
  const sh = (cmd: string, args: readonly string[]): string => {
    const r = deps.run(cmd, args, childEnv);
    if (r.code !== 0)
      throw new StepError(`${cmd} ${args.join(' ')}: mã ${r.code}\n${r.out.slice(-2000)}`);
    return r.out;
  };
  const hf = env['HF_CLI'] ?? 'hf';
  const py = env['COMPAT_PYTHON'] ?? 'python3';
  const headSha = async (type: 'datasets' | 'models', repo: string): Promise<string> => {
    const info = (await api(`/api/${type}/${repo}/revision/main`)) as { sha?: unknown };
    if (typeof info.sha !== 'string' || !/^[0-9a-f]{40}$/.test(info.sha))
      throw new StepError(`${repo}: không đọc được commit`);
    return info.sha;
  };
  const isPrivate = async (type: 'datasets' | 'models', repo: string): Promise<boolean> => {
    const info = (await api(`/api/${type}/${repo}`)) as { private?: unknown };
    return info.private === true;
  };

  let jobId: string | null = null;
  try {
    log('');
    log('== 0. Kiểm miễn phí');
    const who = (await api('/api/whoami-v2')) as {
      name?: string;
      orgs?: { name?: string }[];
      canPay?: unknown;
    };
    const spaces = [who.name, ...(who.orgs ?? []).map((x) => x.name)];
    if (!spaces.includes(o.namespace))
      throw new StepError(`token không thuộc namespace ${o.namespace} (có: ${spaces.join(', ')})`);
    log(
      `Token của ${who.name}; namespace ${o.namespace} hợp lệ.` +
        (typeof who.canPay === 'boolean' ? ` canPay=${who.canPay}.` : ''),
    );
    // Trần chi phí: giá thật của flavor tra từ jobs/hardware, trước mọi bước ghi lên Hub.
    const est = estimateFromHardware(await api('/api/jobs/hardware'), o);
    if (typeof est === 'string') throw new StepError(`${est}; không tạo job`);
    if (typeof cap !== 'number' || est > cap)
      throw new StepError(
        `ước chi phí ${est.toFixed(4)} USD vượt trần ${String(cap)} USD; giảm --timeout hoặc nâng --max-cost-usd`,
      );
    log(`Ước chi phí trần ${est.toFixed(4)} USD (giá jobs/hardware), trong trần ${cap} USD.`);
    const ver = sh(py, ['-c', 'import lerobot; print(lerobot.__version__)']).trim();
    if (ver !== '0.6.1') throw new StepError(`COMPAT_PYTHON có lerobot ${ver}, cần 0.6.1`);

    log('== a. Tạo dataset tổng hợp tại máy');
    const work = o.workdir ?? mkdtempSync(join(tmpdir(), 'faibotic-train-real-'));
    log(
      sh('sh', [join(ROOT, 'tools/compat/synth/build.sh'), work, String(o.episodes), '1'])
        .trim()
        .split('\n')
        .at(-1) ?? '',
    );
    const datasetDir = join(work, 'dataset');

    log(`== b. [GHI LÊN HUB] repo dataset riêng tư ${o.datasetRepo}`);
    sh(hf, ['repos', 'create', o.datasetRepo, '--repo-type', 'dataset', '--private', '--exist-ok']);
    if (!(await isPrivate('datasets', o.datasetRepo)))
      throw new StepError(`${o.datasetRepo} không riêng tư; dừng, không upload`);
    sh(hf, [
      'upload',
      o.datasetRepo,
      datasetDir,
      '.',
      '--repo-type',
      'dataset',
      '--commit-message',
      'Faibotic: dataset tổng hợp thử',
    ]);
    const dsSha = await headSha('datasets', o.datasetRepo);
    log(`Dataset ghim commit ${dsSha}.`);

    log(`== c. [GHI LÊN HUB, CÔNG KHAI] repo kịch bản ${o.scriptsRepo}`);
    sh(hf, ['repos', 'create', o.scriptsRepo, '--repo-type', 'model', '--public', '--exist-ok']);
    for (const p of Object.keys(TRAIN_JOB_FILES)) {
      sh(hf, [
        'upload',
        o.scriptsRepo,
        join(ROOT, p),
        p,
        '--repo-type',
        'model',
        '--commit-message',
        `Faibotic: ${p}`,
      ]);
    }
    const scSha = await headSha('models', o.scriptsRepo);
    for (const [p, want] of Object.entries(TRAIN_JOB_FILES)) {
      const res = await deps.fetch(`${HUB}/${o.scriptsRepo}/resolve/${scSha}/${p}`);
      const got = createHash('sha256')
        .update(Buffer.from(await res.arrayBuffer()))
        .digest('hex');
      if (!res.ok || got !== want)
        throw new StepError(`${p}: tải lại không token lệch SHA-256 (HTTP ${res.status})`);
    }
    log(`Kịch bản ghim commit ${scSha}; tải lại không token, SHA-256 khớp.`);

    log('== d. Dựng thân yêu cầu');
    const body = buildTrainJobBody({
      spec: trainSpec(o, dsSha),
      scripts: { type: 'model', repo: o.scriptsRepo, revision: scSha },
      token,
    });
    for (const l of JSON.stringify(maskedBody(body), null, 2).split('\n')) log(l);

    const cost = maxCostUsd(o);
    log(
      `== e. [TỐN PHÍ] tạo job ${o.flavor}, timeout ${o.timeoutSeconds} s` +
        (cost === null ? '' : `, trần ${cost.toFixed(4)} USD`),
    );
    const job = (await api(`/api/jobs/${encodeURIComponent(o.namespace)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })) as { id?: unknown };
    if (typeof job.id !== 'string') throw new StepError('trả lời tạo job không có id');
    jobId = job.id;

    log('== f. Theo dõi');
    log(`Job id: ${jobId}`);
    log(`URL: ${HUB}/jobs/${encodeURIComponent(o.namespace)}/${encodeURIComponent(jobId)}`);
    log(`Log: hf jobs logs ${jobId} --namespace ${o.namespace}`);
    log(`Huỷ: hf jobs cancel ${jobId} --namespace ${o.namespace}`);
    log(`Kết quả (khi xong): ${HUB}/${o.outputRepo}`);
    log('');
    for (const l of cleanupLines(o, jobId)) log(l);
    return 0;
  } catch (e) {
    log(`Lỗi: ${e instanceof Error ? e.message : String(e)}`);
    log('Dừng. Các repo đã tạo (nếu có) chưa xoá:');
    for (const l of cleanupLines(o, jobId)) log(l);
    return 1;
  }
}

if (
  process.argv[1] !== undefined &&
  dirname(process.argv[1]) === import.meta.dirname &&
  process.argv[1].endsWith('submit-real.ts')
) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
