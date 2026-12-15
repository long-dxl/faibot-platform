// SPDX-License-Identifier: Apache-2.0
// Kiểm chữ ký policy và quan sát; dùng chung cho mọi cài đặt `PolicyRuntime`.
import type { Observation, PolicySpec } from './contracts.ts';
import { PolicyError } from './errors.ts';

/** Tên input/output ONNX của ACT đã xuất, theo khoá feature của LeRobot. */
export const ONNX_STATE_INPUT = 'observation.state';
/** Tiền tố input ảnh: `observation.images.<camera>`. */
export const ONNX_IMAGE_PREFIX = 'observation.images.';
/** Output cụm hành động `[1, chunkSize, actionDim]`. */
export const ONNX_ACTION_OUTPUT = 'action';

/** Đọc và kiểm `PolicySpec` từ JSON (file `*.policy.json` đi kèm `model.onnx`). */
export function parsePolicySpec(raw: unknown): PolicySpec {
  const bad = (why: string): PolicyError =>
    new PolicyError('policy.unsupported_model', `policy spec: ${why}`);
  if (typeof raw !== 'object' || raw === null) throw bad('không phải object');
  const r = raw as Record<string, unknown>;
  const strings = (v: unknown, k: string): string[] => {
    if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === 'string'))
      throw bad(`${k} phải là mảng chuỗi`);
    return v;
  };
  const posInt = (v: unknown, k: string): number => {
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0)
      throw bad(`${k} phải là số nguyên dương`);
    return v;
  };
  const bool = (v: unknown, k: string): boolean => {
    if (typeof v !== 'boolean') throw bad(`${k} phải là boolean`);
    return v;
  };
  if (typeof r['policyType'] !== 'string') throw bad('thiếu policyType');
  if (!Array.isArray(r['cameras'])) throw bad('cameras phải là mảng');
  const cameras = (r['cameras'] as unknown[]).map((c, i) => {
    if (typeof c !== 'object' || c === null) throw bad(`cameras[${i}]`);
    const cc = c as Record<string, unknown>;
    if (typeof cc['name'] !== 'string' || !/^[A-Za-z0-9_]+$/.test(cc['name']))
      throw bad(`cameras[${i}].name`);
    return {
      name: cc['name'],
      width: posInt(cc['width'], 'width'),
      height: posInt(cc['height'], 'height'),
    };
  });
  const chunkSize = posInt(r['chunkSize'], 'chunkSize');
  const nActionSteps = posInt(r['nActionSteps'], 'nActionSteps');
  if (nActionSteps > chunkSize) throw bad('nActionSteps > chunkSize');
  return {
    policyType: r['policyType'],
    stateNames: strings(r['stateNames'], 'stateNames'),
    actionNames: strings(r['actionNames'], 'actionNames'),
    cameras,
    chunkSize,
    nActionSteps,
    fps: posInt(r['fps'], 'fps'),
    needsTask: r['needsTask'] === undefined ? false : bool(r['needsTask'], 'needsTask'),
  };
}

/** Quan sát đúng chiều với chữ ký; sai thì ném `policy.shape_mismatch`. */
export function checkObservation(spec: PolicySpec, obs: Observation): void {
  const mismatch = (why: string): PolicyError =>
    new PolicyError('policy.shape_mismatch', `quan sát tick ${obs.tick}: ${why}`);
  if (obs.state.length !== spec.stateNames.length) {
    throw mismatch(`state dài ${obs.state.length}, cần ${spec.stateNames.length}`);
  }
  for (const v of obs.state)
    if (!Number.isFinite(v)) throw mismatch('state có giá trị không hữu hạn');
  if (spec.needsTask && (obs.task === undefined || obs.task.trim() === ''))
    throw mismatch('policy cần task');
  for (const cam of spec.cameras) {
    const img = obs.images[cam.name];
    if (img === undefined) throw mismatch(`thiếu ảnh ${cam.name}`);
    if (img.width !== cam.width || img.height !== cam.height) {
      throw mismatch(`ảnh ${cam.name} ${img.width}x${img.height}, cần ${cam.width}x${cam.height}`);
    }
    if (img.data.length !== cam.width * cam.height * 3)
      throw mismatch(`ảnh ${cam.name} sai độ dài dữ liệu`);
  }
}
