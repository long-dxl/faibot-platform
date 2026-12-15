// SPDX-License-Identifier: Apache-2.0
// `@faibotic/policy/hub-model`: tải model ACT vào Cache Storage ở main bằng `fetch` của `HubAuth`, báo tiến độ
// cho UI (PLAN mục 3.10). Không nhập ORT. policy.worker mở model từ cache này.
export {
  MODEL_FILE,
  POLICY_CACHE_PREFIX,
  SPEC_FILE,
  checkModelRef,
  downloadModelToCache,
  hubResolveUrl,
  policyCacheName,
  type CacheLike,
  type CacheStorageLike,
  type DownloadModelOptions,
  type DownloadModelResult,
  type ModelProgress,
  type ModelRef,
} from './onnx/model-cache.ts';
