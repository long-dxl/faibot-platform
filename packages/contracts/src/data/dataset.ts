// SPDX-License-Identifier: Apache-2.0
// C9. Ghi dataset LeRobot v3.0 trên web (bố cục và tên khoá theo lerobot 0.6.1
// `datasets/{lerobot_dataset,dataset_writer,dataset_metadata,io_utils}.py`). Chỉ kiểu và hằng.
// v0.1 (WP-303, PLAN mục 3.7): ảnh qua `FrameEnvelope` (C8), tuỳ chọn codec, `status()`, cờ `resume`,
// ba mã lỗi mới. Chỉ thêm; `images` đổi kiểu phần tử từ `VideoFrame` sang `FrameEnvelope`.
// v0.2 (WP-305b): ghi bền và khôi phục sau crash. Chỉ thêm: `DatasetWriter.open?` (như `begin`, trả
// `DatasetHandle` kèm `recovery`; `begin` giữ `Promise<void>`), `resume` có hành vi, `DatasetStore.write`
// nguyên tử, khoá kho `DatasetStore.lock?`, `DatasetStorage` (liệt kê, dọn), `DatasetSummary`/
// `DatasetEpisodeInfo` để xem lại. Lần phá vỡ kế tiếp (bản 3) gộp: `begin` trả handle, bỏ `open`.
import type { ContractError, ErrorCodeOf } from '../infra/errors.ts';
import type { FrameEnvelope } from '../ui/camera.ts';

/** `CODEBASE_VERSION` của LeRobot 0.6.1; ghi vào `meta/info.json`. */
export const DATASET_CODEBASE_VERSION = 'v3.0';

/** Kiểu dữ liệu của một đặc trưng, như trường `dtype` trong `info.json`. */
export type FeatureDtype = 'float32' | 'float64' | 'int64' | 'int32' | 'bool' | 'video' | 'image';

/** Một đặc trưng do người dùng khai (không gồm 5 cột mặc định `timestamp`, `frame_index`…). */
export interface FeatureDef {
  readonly dtype: FeatureDtype;
  /** Vector: `[n]`; ảnh/video: `[height, width, channels]`. */
  readonly shape: readonly number[];
  /** Vector: tên từng phần tử (`<motor>.pos`); ảnh/video: `['height', 'width', 'channels']`. */
  readonly names: readonly string[] | null;
}

/**
 * Bộ đặc trưng theo tên LeRobot: `action`, `observation.state`, `observation.images.<camera>`.
 * Thứ tự khoá là thứ tự cột trong `info.json` và parquet.
 */
export type FeatureSpec = Readonly<Record<string, FeatureDef>>;

/** Codec video của dataset (ADR 0008 mục 6): H.264 mặc định, AV1 khi trình duyệt mã hoá được. */
export type VideoCodec = 'h264' | 'av1';

/** Codec dùng khi `DatasetMeta.video` vắng. */
export const DEFAULT_VIDEO_CODEC: VideoCodec = 'h264';

/** Tuỳ chọn video của dataset. Writer ghi codec thật của file vào `info.json` (`video.codec`). */
export interface DatasetVideoOptions {
  readonly codec: VideoCodec;
}

/** Thông tin bắt đầu một dataset. */
export interface DatasetMeta {
  /** `<namespace>/<tên>` trên Hub. */
  readonly repoId: string;
  /** `robot_type` trong `info.json`, ví dụ `so_follower` (tên LeRobot ghi khi lerobot-record). */
  readonly robotType: string;
  readonly fps: number;
  readonly features: FeatureSpec;
  /** Tuỳ chọn video; vắng thì `{ codec: DEFAULT_VIDEO_CODEC }`. Bỏ qua khi không có đặc trưng video. */
  readonly video?: DatasetVideoOptions;
}

/** Tuỳ chọn `begin`. */
export interface DatasetBeginOptions {
  /**
   * Ghi tiếp dataset đã có trên kho: khôi phục trước (xoá file của episode dở, xem `DatasetRecovery`), kiểm
   * `fps`, `robotType`, đặc trưng và codec trùng `info.json` (lệch thì `dataset.meta_invalid`,
   * `detail.reason = 'resume_mismatch'`), rồi episode mới nối sau các episode đã chốt. Kho chưa có dataset thì
   * như ghi mới. Vắng hoặc `false` mà kho đã có `info.json`: `dataset.state`.
   */
  readonly resume?: boolean;
}

/** Một khung ghi vào episode đang mở. */
export interface DatasetFrame {
  /**
   * Giá trị từng đặc trưng số theo tên trong `FeatureSpec` (độ dài đúng `shape[0]`). Bản v0 chỉ nhận
   * đặc trưng vector `float32`; `float64`, `int64`, `int32`, `bool` trong `FeatureDtype` để dành,
   * `begin` trả `dataset.meta_invalid` nếu gặp.
   */
  readonly values: Readonly<Record<string, Float32Array>>;
  /**
   * Ảnh từng camera theo tên đặc trưng video (`observation.images.<camera>`, `camera` trùng
   * `FrameEnvelope.camera`); khung nào có đặc trưng video thì phải có đủ ảnh mọi camera.
   * Writer nhận quyền sở hữu và đóng mỗi `VideoFrame` đúng một lần, kể cả khi `addFrame` ném lỗi.
   * `tCaptureMs` cùng đồng hồ với `t`; writer chỉ dùng để đo độ lệch ảnh–khớp.
   */
  readonly images?: Readonly<Record<string, FrameEnvelope>>;
  /**
   * Mốc thời gian của tick (ms, `performance.timeOrigin + performance.now()`). Chỉ để ghép ảnh–khớp;
   * `timestamp` trong parquet luôn là `frame_index / fps` như LeRobot.
   */
  readonly t: number;
}

/** Kết quả chốt một episode. */
export interface EpisodeResult {
  /** `episode_index`, bắt đầu từ 0. */
  readonly index: number;
  readonly frames: number;
}

/**
 * Kết quả khôi phục một dataset trên kho (chạy ở mỗi `begin` và khi mở màn Dataset). Mốc chốt là `info.json`:
 * episode nào chưa vào `info.json` thì bị loại. Dữ liệu thuần.
 */
export interface DatasetRecovery {
  /**
   * `clean`: lần trước đóng đúng cách, không có gì để xoá; `recovered`: lần trước chết giữa chừng (còn file
   * đánh dấu) hoặc có file thừa, đã dọn; `empty`: chưa có episode nào được chốt và không có gì để dọn.
   * `recovered` được ưu tiên: lần ghi chết trước khi chốt episode đầu vẫn báo `recovered` với `episodes = 0`.
   */
  readonly state: 'clean' | 'recovered' | 'empty';
  /** Episode và khung đã chốt còn nguyên. */
  readonly episodes: number;
  readonly frames: number;
  /** Chỉ số episode đang mở hoặc đang lưu lúc chết (bị loại); `null` khi không có. */
  readonly lostEpisode: number | null;
  /** File đã xoá (episode dở, file tạm), đường dẫn tương đối. */
  readonly removed: readonly string[];
}

/** Dataset trên kho, đọc được bằng `LeRobotDataset` 0.6.1. */
export interface DatasetHandle {
  readonly repoId: string;
  readonly totalEpisodes: number;
  readonly totalFrames: number;
  /** Danh sách đường dẫn tương đối của dataset (để upload); không gồm file nội bộ `.faibotic/`. */
  readonly files: readonly string[];
  /** Có khi `open` vừa khôi phục kho (mọi lần `open`; `state = 'empty'` với dataset mới). */
  readonly recovery?: DatasetRecovery;
}

/** Trạng thái writer, đọc đồng bộ (recorder gửi lên C5 theo nhịp ≥ 2 Hz). Dữ liệu thuần. */
export interface DatasetWriterStatus {
  /** Có episode đang mở (đã nhận ít nhất một khung, chưa chốt hoặc bỏ). */
  readonly open: boolean;
  /** Khung đã nhận của episode đang mở. */
  readonly episodeFrames: number;
  /** Episode đã chốt và tổng khung của chúng. */
  readonly episodes: number;
  readonly totalFrames: number;
  /** Khung đã gửi bộ mã hoá mà chưa ra chunk, lớn nhất trong các camera. */
  readonly encodeQueue: number;
  /** Byte đang giữ trong RAM cho episode đang mở (chunk video đã mã hoá và hàng dữ liệu). */
  readonly bufferedBytes: number;
  /** Khung đã nhận rồi bị bỏ (cùng episode bị bỏ hoặc lỗi) kể từ `begin`. */
  readonly droppedFrames: number;
  /**
   * Lỗi làm hỏng episode đang mở mà chưa báo qua lời gọi nào (bộ mã hoá lỗi giữa chừng, hàng đợi
   * mã hoá dồn quá trần). Khi khác `null`: `addFrame`, `endEpisode` ném lỗi này; `discardEpisode`
   * xoá lỗi để ghi episode mới.
   */
  readonly error: ContractError | null;
}

/** Ghi dataset theo episode. Mỗi lần `endEpisode` xong thì dataset trên kho đã load được. */
export interface DatasetWriter {
  /**
   * Mở dataset. Có đặc trưng video thì kiểm codec trước (`VideoEncoder.isConfigSupported`), không
   * mã hoá được thì `dataset.codec_unsupported`. Giữ khoá kho (`DatasetStore.lock`) tới `finalize`; kho đang
   * bị writer khác giữ thì `dataset.state` (`detail.reason = 'locked'`). Khôi phục kho trước khi ghi.
   */
  begin(meta: DatasetMeta, opts?: DatasetBeginOptions): Promise<void>;
  /**
   * Tuỳ chọn (v0.2): làm đúng việc của `begin` và trả trạng thái dataset lúc mở (episode đã chốt,
   * `recovery`). Gọi một trong hai, không gọi cả hai. Bên gọi dùng `open` khi writer có, không có thì `begin`.
   */
  open?(meta: DatasetMeta, opts?: DatasetBeginOptions): Promise<DatasetHandle>;
  /**
   * Thêm một khung vào episode đang mở (đồng bộ: đệm hàng dữ liệu, đưa ảnh vào bộ mã hoá, không đợi).
   * Ném `DatasetError` khi sai đặc trưng; ném `dataset.realtime` khi hàng đợi mã hoá vượt trần
   * (`detail.kind = 'encode_queue'`) và `dataset.encode_failed` khi bộ mã hoá đã lỗi. Sau hai lỗi
   * này episode hỏng: bên gọi phải `discardEpisode`.
   */
  addFrame(frame: DatasetFrame): void;
  /** Trạng thái hiện tại; không IO. */
  status(): DatasetWriterStatus;
  /**
   * Chốt episode với một task (chuỗi mô tả); ghi data, meta/episodes, tasks, `stats.json` (cập nhật
   * ở mỗi episode để dataset khôi phục sau crash vẫn có stats) và info.
   */
  endEpisode(task: string): Promise<EpisodeResult>;
  /** Bỏ episode đang mở, không ghi gì; đóng mọi khung và bộ mã hoá của episode đó. */
  discardEpisode(): void;
  /** Đóng writer và trả thông tin dataset; không ghi thêm dữ liệu (mọi file đã ghi ở `endEpisode`). */
  finalize(): Promise<DatasetHandle>;
}

/** Khoá độc quyền một dataset; trình duyệt tự nhả khi tab chết. */
export interface DatasetStoreLock {
  release(): void;
}

/**
 * Kho file của writer (OPFS trên trình duyệt, thư mục trong test Node). Đường dẫn tương đối dùng `/`,
 * tính từ gốc dataset.
 */
export interface DatasetStore {
  /**
   * Thay toàn bộ file, nguyên tử: lỗi hoặc tab chết giữa chừng thì file còn nguyên bản cũ (hoặc vẫn không
   * có), không bao giờ là bản dở. Chỉ hoàn tất khi dữ liệu đã nằm trong kho.
   */
  write(path: string, data: Uint8Array): Promise<void>;
  read(path: string): Promise<Uint8Array | null>;
  remove(path: string): Promise<void>;
  /** Mọi file dưới `prefix` (đệ quy), đường dẫn tương đối tính từ gốc. */
  list(prefix: string): Promise<string[]>;
  /**
   * Khoá độc quyền dataset (một writer mỗi dataset, kể cả giữa các tab). Đang bị giữ thì ném `dataset.state`
   * với `detail.reason = 'locked'`. Kho không có khoá (bộ nhớ, test) thì bỏ qua.
   */
  lock?(): Promise<DatasetStoreLock>;
}

/** Một episode đã chốt, để xem lại (đọc từ `meta/episodes`). */
export interface DatasetEpisodeInfo {
  readonly index: number;
  readonly frames: number;
  readonly tasks: readonly string[];
}

/** Tóm tắt một dataset trên máy, dữ liệu thuần. */
export interface DatasetSummary {
  readonly repoId: string;
  readonly fps: number;
  readonly robotType: string;
  readonly totalEpisodes: number;
  readonly totalFrames: number;
  /** Codec video trong `info.json`; `null` khi không có camera. */
  readonly codec: VideoCodec | null;
  /** Tổng byte file của dataset. */
  readonly bytes: number;
  /** Còn file đánh dấu của lần ghi chết giữa chừng: mở bằng `resume` hoặc gọi khôi phục để dọn. */
  readonly needsRecovery: boolean;
  /** Chỉ có khi hỏi chi tiết một dataset. */
  readonly episodes?: readonly DatasetEpisodeInfo[];
}

/** Mọi dataset trên máy (OPFS `datasets/<namespace>/<tên>`): liệt kê, dung lượng, dọn. */
export interface DatasetStorage {
  status(): Promise<StorageStatus>;
  /** Dataset trên máy, sắp theo `repoId`; thư mục chưa có `info.json` vẫn liệt kê (0 episode). */
  list(): Promise<DatasetSummary[]>;
  /** Tóm tắt kèm danh sách episode; không có thì `null`. */
  describe(repoId: string): Promise<DatasetSummary | null>;
  /** Xoá hẳn một dataset. Đang có writer giữ khoá thì `dataset.state` (`reason = 'locked'`). */
  clear(repoId: string): Promise<void>;
}

/** Dung lượng kho (OPFS: `navigator.storage.estimate()` và `persisted()`). */
export interface StorageStatus {
  readonly usageBytes: number;
  readonly quotaBytes: number;
  readonly persisted: boolean;
}

/** Mã lỗi miền `dataset`. Thông điệp tiếng Việt nằm ở Studio. */
export const DATASET_ERROR_CODES = [
  /** Gọi sai thứ tự (addFrame trước begin, endEpisode khi episode rỗng…). */
  'dataset.state',
  /** Khung thiếu hoặc thừa đặc trưng, sai độ dài, giá trị không hữu hạn. */
  'dataset.frame_invalid',
  /** `FeatureSpec` hoặc `DatasetMeta` không hợp lệ (tên, dtype, shape, fps). */
  'dataset.meta_invalid',
  /** Kho từ chối ghi vì hết hạn mức. */
  'dataset.quota',
  /** Lỗi đọc/ghi kho khác. */
  'dataset.io',
  /** Bộ mã hoá video báo lỗi hoặc đóng mp4 lỗi; episode đang mở bị bỏ. */
  'dataset.encode_failed',
  /** Trình duyệt không mã hoá được codec đã chọn với cấu hình của camera. */
  'dataset.codec_unsupported',
  /**
   * Không giữ được thời gian thực, episode bị bỏ để không ghi dữ liệu lệch. `detail.kind`:
   * một giá trị của `DatasetRealtimeKind`.
   */
  'dataset.realtime',
] as const satisfies readonly ErrorCodeOf<'dataset'>[];

/** Một mã lỗi dataset đã khai báo. */
export type DatasetErrorCode = (typeof DATASET_ERROR_CODES)[number];

/**
 * `detail.kind` của `dataset.realtime`: `encode_queue` hàng đợi mã hoá vượt trần (writer);
 * `gap` quá 3 tick liền dùng lại số đọc (runtime); `camera_stale` ảnh cũ hơn 3 chu kỳ so với tick,
 * `join` thiếu mẫu hoặc ảnh của một tick quá một chu kỳ (recorder); `no_reading` một khớp không có giá trị
 * hữu hạn ở mọi nguồn được phép (state: số đọc tick này, state trước, số đọc lúc vào phiên; action: goal tick
 * này, goal cuối đã gửi), mẫu không gửi (runtime).
 */
export type DatasetRealtimeKind = 'encode_queue' | 'gap' | 'camera_stale' | 'join' | 'no_reading';
