// SPDX-License-Identifier: Apache-2.0
// C12: lớp giả cài đủ TrainService thì biên dịch được; mã lỗi đúng miền `train`.
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { ErrorCodeOf } from './errors.ts';
import {
  TRAIN_ERROR_CODES,
  TRAIN_JOB_STAGES,
  TRAIN_TERMINAL_STAGES,
  type TrainCostEstimate,
  type TrainErrorCode,
  type TrainJob,
  type TrainLogLine,
  type TrainService,
  type TrainSpec,
} from './train.ts';

const job: TrainJob = {
  id: 'job1',
  namespace: 'lab',
  stage: 'RUNNING',
  message: null,
  flavor: 't4-small',
  timeoutSeconds: 2400,
  outputRepo: 'lab/act-1',
  createdAt: null,
  url: 'https://huggingface.co/jobs/lab/job1',
};

class FakeTrain implements TrainService {
  hardware() {
    return Promise.resolve([
      { name: 't4-small', prettyName: 'T4', accelerator: 'T4', costPerMinuteUsd: 0.006667 },
    ]);
  }
  estimateCost(flavor: string, timeoutSeconds: number): Promise<TrainCostEstimate> {
    return Promise.resolve({
      flavor,
      timeoutSeconds,
      costPerMinuteUsd: 0.006667,
      maxCostUsd: (0.006667 * timeoutSeconds) / 60,
    });
  }
  create(_spec: TrainSpec) {
    return Promise.resolve(job);
  }
  status() {
    return Promise.resolve(job);
  }
  list() {
    return Promise.resolve([job]);
  }
  logs(_id: string, onLine: (l: TrainLogLine) => void) {
    onLine({ text: 'step:20 loss:0.5', timestamp: null, step: 20, loss: 0.5 });
    return Promise.resolve();
  }
  cancel() {
    return Promise.resolve();
  }
}

describe('contracts.train (C12)', () => {
  it('lớp giả cài đủ TrainService', async () => {
    const s: TrainService = new FakeTrain();
    const est = await s.estimateCost('t4-small', 2400);
    expect(est.maxCostUsd).toBeCloseTo(0.26668, 5);
  });

  it('mã lỗi thuộc miền train, không trùng', () => {
    expectTypeOf<TrainErrorCode>().toExtend<ErrorCodeOf<'train'>>();
    expect(new Set(TRAIN_ERROR_CODES).size).toBe(TRAIN_ERROR_CODES.length);
    for (const c of TRAIN_ERROR_CODES) expect(c.startsWith('train.')).toBe(true);
  });

  it('pha kết thúc là tập con của các pha', () => {
    for (const s of TRAIN_TERMINAL_STAGES) expect(TRAIN_JOB_STAGES).toContain(s);
  });

  it('timeoutSeconds là trường bắt buộc của TrainSpec', () => {
    // @ts-expect-error thiếu timeoutSeconds
    const bad: TrainSpec = {
      policy: 'act',
      dataset: 'lab/d',
      outputRepo: 'lab/m',
      steps: 1,
      batchSize: 1,
      flavor: 'cpu-basic',
    };
    expect(bad.policy).toBe('act');
  });
});
