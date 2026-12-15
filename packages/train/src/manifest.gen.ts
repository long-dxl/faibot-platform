// SPDX-License-Identifier: Apache-2.0
// Sinh bởi tools/train-job/manifest.mjs; không sửa tay. Kịch bản job (C15) và SHA-256 của từng file.

/** Kịch bản chính, đường dẫn trong repo kịch bản. */
export const TRAIN_JOB_ENTRY = 'tools/train-job/job/train_job.py';

/** Đường dẫn trong repo kịch bản → SHA-256 (hex). */
export const TRAIN_JOB_FILES: Readonly<Record<string, string>> = {
  'tools/export-onnx/export_act.py':
    '28722384549abf28c9a76fe70d4764a0bc55e874dca1abce7e2fed5983843a13',
  'tools/train-job/job/train_job.py':
    '4b7833d7f4e80c6fbead15ca9c7259e6990b81f514958c53db9de375277f9282',
};
