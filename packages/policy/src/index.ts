// SPDX-License-Identifier: Apache-2.0
// @faibotic/policy: PolicyRuntime theo C11. Policy giả cho e2e (WP-506) và lõi chạy ACT ONNX.
export { FakePolicyRuntime, mulberry32, type FakePolicyOptions } from './fake/fake-policy.ts';
export {
  OnnxPolicyRuntime,
  expectedInputs,
  imageToChw,
  type FeedTensor,
  type OnnxPolicySource,
  type OrtBackend,
  type OrtSession,
  type OutTensor,
} from './onnx/onnx-policy.ts';
export { ortWebBackend, type OrtWebOptions } from './onnx/ort-web.ts';
export {
  CHUNK_MARGIN_FRACTION,
  DEV_TARGET_P95_MS,
  INFER_TIMEOUT_MARGIN_MS,
  ROLLOUT_INFER_TIMEOUT_MS,
  chunkCycleThresholdMs,
  chunkInferTimeoutMs,
  loadWithSelfTest,
  neutralObservation,
  p95,
  probeGpu,
  type ChunkCycleOptions,
  type GpuLike,
  type GpuProbe,
  type SelfTestOptions,
  type SelfTestResult,
} from './onnx/self-test.ts';
export { createOrtBackend, type OrtLoaderOptions, type OrtModule } from './onnx/backend.ts';
export {
  MODEL_FILE,
  POLICY_CACHE_PREFIX,
  SPEC_FILE,
  cachedModelSource,
  checkModelRef,
  downloadModelToCache,
  hubResolveUrl,
  notCachedError,
  policyCacheName,
  type CacheLike,
  type CacheStorageLike,
  type DownloadModelOptions,
  type DownloadModelResult,
  type ModelProgress,
  type ModelRef,
} from './onnx/model-cache.ts';
export { PolicyError } from './errors.ts';
export {
  ONNX_ACTION_OUTPUT,
  ONNX_IMAGE_PREFIX,
  ONNX_STATE_INPUT,
  checkObservation,
  parsePolicySpec,
} from './spec.ts';
export {
  openBrowserPolicy,
  type OpenBrowserPolicyOptions,
  type OpenedPolicy,
} from './worker/open.ts';
