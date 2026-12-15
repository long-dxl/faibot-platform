// SPDX-License-Identifier: Apache-2.0
// Thân yêu cầu `POST /api/jobs/{namespace}` cho một job train (C15, `tools/train-job/SPEC.md`).
// Định dạng REST theo `huggingface_hub` `_create_job_spec` và `Volume.to_dict`, đã chạy thật 21/11/2026.
// Kịch bản tới job bằng `volumes` (repo kịch bản công khai, ghim mã commit, chỉ-đọc); lệnh khởi động
// inline kiểm SHA-256 từng file, lệch thì dừng; không có volume thì tải file ghim revision rồi kiểm như trên.
import type { HubRepoType, TrainSpec } from '@faibotic/contracts';
import { TRAIN_JOB_ENTRY, TRAIN_JOB_FILES } from './manifest.gen.ts';

/**
 * Image `huggingface/lerobot-gpu` ghim theo digest (ADR 0008 mục 7). Docker Hub chỉ có tag `latest`;
 * digest này là `latest` tra ngày 21/11/2026 (cập nhật 2026-11-21T02:14Z, amd64, khoảng 5,0 GB nén).
 * Job vẫn `pip install lerobot==0.6.1` và tự kiểm phiên bản.
 */
export const TRAIN_IMAGE =
  'huggingface/lerobot-gpu@sha256:f4db149bd5cf04fc7c0c723246bb3260b67652c76b528525edafcaca21bb6872';

/** Nơi mount repo kịch bản trong container. */
export const SCRIPTS_MOUNT = '/faibotic';

/** Phiên bản bố cục biến môi trường của job (C15). Tăng khi đổi tên hay nghĩa một biến. */
export const JOB_SPEC_VERSION = '1';

/** Nhãn đánh dấu job do Studio tạo; `list()` lọc theo nhãn này. */
export const TRAIN_LABEL = 'faibotic-train';

/** Repo kịch bản đã phát hành: repo công khai của Faibotic, ghim theo mã commit. */
export interface TrainScripts {
  readonly type: HubRepoType;
  /** `<namespace>/<tên>`. */
  readonly repo: string;
  /** Mã commit đầy đủ (40 hex). Không nhận tên nhánh: nhánh đổi được nội dung. */
  readonly revision: string;
  /** Đường dẫn trong repo → SHA-256 (hex). Mặc định: danh sách sinh từ mã nguồn (`manifest.gen.ts`). */
  readonly files?: Readonly<Record<string, string>>;
}

/** Một volume mount vào container. */
export interface JobVolume {
  readonly type: HubRepoType;
  readonly source: string;
  readonly mountPath: string;
  readonly revision: string;
  readonly readOnly: true;
}

/** Thân yêu cầu tạo job. */
export interface TrainJobBody {
  readonly command: string[];
  readonly arguments: string[];
  readonly environment: Record<string, string>;
  readonly secrets: { readonly HF_TOKEN: string };
  readonly flavor: string;
  readonly timeoutSeconds: number;
  readonly dockerImage: string;
  readonly labels: Record<string, string>;
  readonly volumes: JobVolume[];
}

const SAFE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9_./-]+$/;
const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** Kiểm dạng của `TrainScripts`; trả danh sách file đã chọn. Ném `Error` với thông điệp kỹ thuật. */
export function checkScripts(scripts: TrainScripts): Readonly<Record<string, string>> {
  if (!REPO.test(scripts.repo)) throw new Error(`scripts.repo sai dạng: ${scripts.repo}`);
  if (!COMMIT.test(scripts.revision)) throw new Error('scripts.revision phải là mã commit 40 hex');
  const files = scripts.files ?? TRAIN_JOB_FILES;
  if (!(TRAIN_JOB_ENTRY in files)) throw new Error(`danh sách file thiếu ${TRAIN_JOB_ENTRY}`);
  for (const [p, h] of Object.entries(files)) {
    if (!SAFE_PATH.test(p)) throw new Error(`đường dẫn kịch bản không an toàn: ${p}`);
    if (!SHA256.test(h)) throw new Error(`SHA-256 sai dạng cho ${p}`);
  }
  return files;
}

/**
 * Lệnh khởi động chạy inline: tìm kịch bản ở volume, không có thì tải file ghim revision từ repo công
 * khai (không gửi token), kiểm SHA-256 từng file, lệch thì in `FAIBOTIC_ERROR train.scripts_mismatch`
 * và thoát mã 3; khớp thì chạy kịch bản chính bằng cùng trình Python.
 */
export const BOOTSTRAP_PY = `import hashlib, json, os, sys, urllib.request
env = os.environ
files = json.loads(env["FAIBOTIC_SCRIPTS_SHA256"])
root = env["FAIBOTIC_SCRIPTS_DIR"]
def present(d):
    return all(os.path.isfile(os.path.join(d, p)) for p in files)
source = "volume"
if not present(root):
    source = "download"
    root = "/tmp/faibotic-scripts"
    kind = "datasets/" if env["FAIBOTIC_SCRIPTS_REPO_TYPE"] == "dataset" else ""
    base = env.get("FAIBOTIC_HUB_URL", "https://huggingface.co") + "/" + kind + env["FAIBOTIC_SCRIPTS_REPO"] + "/resolve/" + env["FAIBOTIC_SCRIPTS_REVISION"] + "/"
    print("FAIBOTIC scripts: volume missing, download pinned revision", flush=True)
    for p in sorted(files):
        dest = os.path.join(root, p)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with urllib.request.urlopen(base + p, timeout=60) as r, open(dest, "wb") as f:
            f.write(r.read())
bad = []
for p, want in sorted(files.items()):
    with open(os.path.join(root, p), "rb") as f:
        if hashlib.sha256(f.read()).hexdigest() != want:
            bad.append(p)
if bad:
    print("FAIBOTIC_ERROR train.scripts_mismatch " + ",".join(bad), flush=True)
    sys.exit(3)
print("FAIBOTIC scripts ok source=" + source + " files=" + str(len(files)), flush=True)
child = dict(env, FAIBOTIC_SCRIPTS_DIR=root)
entry = os.path.join(root, env["FAIBOTIC_ENTRY"])
os.execve(sys.executable, [sys.executable, entry], child)
`;

/** Tham số dựng thân yêu cầu, ngoài `TrainSpec`. */
export interface TrainJobInput {
  readonly spec: TrainSpec;
  readonly scripts: TrainScripts;
  /** Token đi vào `secrets`; không vào lệnh, biến môi trường thường hay nhãn. */
  readonly token: string;
  readonly image?: string;
}

/** Dựng thân yêu cầu tạo job train. `spec` phải đã được kiểm (`service.ts`). */
export function buildTrainJobBody(input: TrainJobInput): TrainJobBody {
  const { spec, scripts } = input;
  const files = checkScripts(scripts);
  const environment: Record<string, string> = {
    FAIBOTIC_JOB_SPEC: JOB_SPEC_VERSION,
    FAIBOTIC_POLICY: spec.policy,
    FAIBOTIC_DATASET: spec.dataset,
    FAIBOTIC_OUTPUT_REPO: spec.outputRepo,
    FAIBOTIC_STEPS: String(spec.steps),
    FAIBOTIC_BATCH_SIZE: String(spec.batchSize),
    FAIBOTIC_EXPORT_ONNX: spec.exportOnnx === false ? '0' : '1',
    FAIBOTIC_SCRIPTS_REPO: scripts.repo,
    FAIBOTIC_SCRIPTS_REPO_TYPE: scripts.type,
    FAIBOTIC_SCRIPTS_REVISION: scripts.revision,
    FAIBOTIC_SCRIPTS_DIR: SCRIPTS_MOUNT,
    FAIBOTIC_SCRIPTS_SHA256: JSON.stringify(files),
    FAIBOTIC_ENTRY: TRAIN_JOB_ENTRY,
    FAIBOTIC_IMAGE: input.image ?? TRAIN_IMAGE,
    PYTHONUNBUFFERED: '1',
  };
  if (spec.datasetRevision !== undefined)
    environment.FAIBOTIC_DATASET_REVISION = spec.datasetRevision;
  if (spec.seed !== undefined) environment.FAIBOTIC_SEED = String(spec.seed);
  return {
    command: ['python', '-c', BOOTSTRAP_PY],
    arguments: [],
    environment,
    secrets: { HF_TOKEN: input.token },
    flavor: spec.flavor,
    timeoutSeconds: spec.timeoutSeconds,
    dockerImage: input.image ?? TRAIN_IMAGE,
    labels: { name: TRAIN_LABEL, lerobot: 'true' },
    volumes: [
      {
        type: scripts.type,
        source: scripts.repo,
        mountPath: SCRIPTS_MOUNT,
        revision: scripts.revision,
        readOnly: true,
      },
    ],
  };
}
