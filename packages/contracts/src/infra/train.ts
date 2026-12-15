// SPDX-License-Identifier: Apache-2.0
// C12. Train trên HF Jobs: tạo job, trạng thái, log, huỷ, ước chi phí. Bên dùng: Studio (màn Train).
//
// Studio gọi thẳng API Jobs từ trình duyệt bằng token của phiên `HubAuth` (C10), ở cả hai chế độ:
// `oauth` tạo job dưới namespace cá nhân, `org-token` tạo job dưới tổ chức (ADR 0008 mục 9, 12).
// Job nhận token qua `secrets` để đẩy model; token không nằm trong lệnh, biến môi trường thường,
// nhãn, log hay thông điệp lỗi. Kịch bản trong job và bố cục đầu ra: `tools/train-job/SPEC.md` (C15).
// Lỗi HTTP chung của Hub (401, 402, 403, 429, 5xx, mất mạng, chưa đăng nhập, thiếu quyền) dùng mã `hub.*`
// của C10; mã `train.*` dưới đây chỉ cho lỗi riêng của việc train.
import type { ErrorCodeOf } from './errors.ts';

/** Loại policy train được. v1 chỉ có ACT. */
export const TRAIN_POLICY_TYPES = ['act'] as const;

/** Một loại policy train được. */
export type TrainPolicyType = (typeof TRAIN_POLICY_TYPES)[number];

/** Trần `timeoutSeconds` Studio nhận (24 giờ); HF dừng cứng job ở mốc `timeoutSeconds`. */
export const TRAIN_MAX_TIMEOUT_SECONDS = 86_400;

/** Yêu cầu tạo một job train. */
export interface TrainSpec {
  readonly policy: TrainPolicyType;
  /** Repo dataset `<namespace>/<tên>`, LeRobotDataset v3.0. */
  readonly dataset: string;
  /** Revision của dataset (mã commit hoặc nhánh); mặc định `main`. */
  readonly datasetRevision?: string;
  /** Repo model nhận kết quả, `<namespace>/<tên>`; namespace phải trùng namespace của phiên. Tạo riêng tư nếu chưa có. */
  readonly outputRepo: string;
  readonly steps: number;
  readonly batchSize: number;
  /** Tên phần cứng trong `GET /api/jobs/hardware`, ví dụ `t4-small`. */
  readonly flavor: string;
  /**
   * Bắt buộc. HF dừng cứng job ở mốc này; đây cũng là trần chi phí. Tính cả thời gian kéo image,
   * `pip install`, train và xuất ONNX. Số nguyên, 1 tới `TRAIN_MAX_TIMEOUT_SECONDS`.
   */
  readonly timeoutSeconds: number;
  readonly seed?: number;
  /** Xuất `model.onnx` ở cuối job; mặc định `true`. */
  readonly exportOnnx?: boolean;
}

/** Pha của job, theo `JobStage` của HF. */
export const TRAIN_JOB_STAGES = [
  'SCHEDULING',
  'RUNNING',
  'COMPLETED',
  'CANCELED',
  'ERROR',
  'DELETED',
] as const;

/** Một pha của job. */
export type TrainJobStage = (typeof TRAIN_JOB_STAGES)[number];

/** Các pha kết thúc: job không còn tính tiền. */
export const TRAIN_TERMINAL_STAGES: readonly TrainJobStage[] = [
  'COMPLETED',
  'CANCELED',
  'ERROR',
  'DELETED',
];

/** Trạng thái một job train. Không chứa token hay `secrets`. */
export interface TrainJob {
  readonly id: string;
  readonly namespace: string;
  readonly stage: TrainJobStage;
  /** Thông điệp của HF kèm pha (ví dụ `Job timeout`); `null` khi không có. */
  readonly message: string | null;
  readonly flavor: string;
  readonly timeoutSeconds: number | null;
  /** Repo model nhận kết quả; `null` khi job không do Studio tạo. */
  readonly outputRepo: string | null;
  /** Thời điểm tạo, ISO 8601 theo giờ máy chủ; `null` khi Hub không báo. */
  readonly createdAt: string | null;
  /** Trang job trên Hugging Face. */
  readonly url: string;
}

/** Một loại phần cứng của HF Jobs, đọc từ `GET /api/jobs/hardware`. */
export interface TrainHardware {
  readonly name: string;
  readonly prettyName: string;
  /** Ví dụ `T4`, `A10G`; `null` với máy chỉ có CPU. */
  readonly accelerator: string | null;
  readonly costPerMinuteUsd: number;
}

/** Ước chi phí trần của một job: giá phần cứng × `timeoutSeconds`. Chi phí thật thấp hơn nếu job xong sớm. */
export interface TrainCostEstimate {
  readonly flavor: string;
  readonly timeoutSeconds: number;
  readonly costPerMinuteUsd: number;
  readonly maxCostUsd: number;
}

/** Một dòng log của job, kèm số liệu đọc được từ dòng đó. */
export interface TrainLogLine {
  readonly text: string;
  /** Mốc thời gian của máy chủ, ISO 8601; `null` khi không có. */
  readonly timestamp: string | null;
  /** Bước train và loss, khi dòng là dòng số liệu của `lerobot-train`. */
  readonly step?: number;
  readonly loss?: number;
  /** Mã lỗi khi dòng là dòng báo lỗi của kịch bản job (`FAIBOTIC_ERROR <mã>`). */
  readonly error?: TrainErrorCode;
}

/** Tuỳ chọn đọc log. */
export interface TrainLogOptions {
  readonly signal?: AbortSignal;
  /** `true`: đọc tiếp tới khi job kết thúc hoặc bị huỷ; `false` (mặc định): chỉ đọc phần đã có. */
  readonly follow?: boolean;
}

/** Tạo và theo dõi job train trên HF Jobs. Mọi lời gọi dùng namespace và token của phiên `HubAuth` hiện tại. */
export interface TrainService {
  /** Danh sách phần cứng và giá. */
  hardware(signal?: AbortSignal): Promise<readonly TrainHardware[]>;
  /** Ước chi phí trần; ném `train.unknown_flavor`, `train.timeout_required`. */
  estimateCost(
    flavor: string,
    timeoutSeconds: number,
    signal?: AbortSignal,
  ): Promise<TrainCostEstimate>;
  /** Tạo job. Kiểm `TrainSpec` và quyền trước khi gọi Hub; thiếu `timeoutSeconds` thì ném `train.timeout_required`. */
  create(spec: TrainSpec, signal?: AbortSignal): Promise<TrainJob>;
  status(jobId: string, signal?: AbortSignal): Promise<TrainJob>;
  /** Các job train do Studio tạo trong namespace của phiên, mới nhất trước. */
  list(signal?: AbortSignal): Promise<readonly TrainJob[]>;
  /** Đọc log, gọi `onLine` theo thứ tự; trả về khi luồng log đóng hoặc `signal` huỷ. */
  logs(
    jobId: string,
    onLine: (line: TrainLogLine) => void,
    options?: TrainLogOptions,
  ): Promise<void>;
  /** Huỷ job; job đã kết thúc thì không làm gì. */
  cancel(jobId: string, signal?: AbortSignal): Promise<void>;
}

/** Mã lỗi miền train; thông điệp tiếng Việt nằm ở Studio. */
export const TRAIN_ERROR_CODES = [
  /** Thiếu `timeoutSeconds`, không phải số nguyên dương, hoặc vượt `TRAIN_MAX_TIMEOUT_SECONDS`. */
  'train.timeout_required',
  /** Tham số sai; `detail.field` là tên trường. */
  'train.invalid_spec',
  /** `flavor` không có trong danh sách phần cứng. */
  'train.unknown_flavor',
  /** `outputRepo` không thuộc namespace của phiên; `detail.namespace` là namespace của phiên. */
  'train.namespace_mismatch',
  /** Token OAuth hết hạn trước khi job tới `timeoutSeconds`: job không đẩy được model. Đăng nhập lại rồi tạo job. */
  'train.token_expires_too_soon',
  'train.job_not_found',
  /** Phiên bản LeRobot trong job khác 0.6.1 (job tự dừng). */
  'train.lerobot_version',
  /** Dataset không phải LeRobotDataset v3.0 (job tự dừng); `detail.found` là bản thấy được. */
  'train.dataset_version',
  /** Tổng SHA-256 của kịch bản trong job lệch danh sách đi kèm Studio (job tự dừng). */
  'train.scripts_mismatch',
  /** `lerobot-train` lỗi. */
  'train.train_failed',
  /** Xuất ONNX lỗi hoặc lệch quá ngưỡng so với LeRobot. */
  'train.export_failed',
  /** Đẩy kết quả lên Hub lỗi. */
  'train.push_failed',
  /** Hub trả dữ liệu không đúng dạng. */
  'train.bad_response',
] as const satisfies readonly ErrorCodeOf<'train'>[];

/** Một mã lỗi train đã khai báo. */
export type TrainErrorCode = (typeof TRAIN_ERROR_CODES)[number];
