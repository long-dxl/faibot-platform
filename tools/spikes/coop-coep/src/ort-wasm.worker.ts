// SPDX-License-Identifier: Apache-2.0
// Mục 2: ORT Web, EP wasm, một luồng, wasm tự host, trong worker của trang.
import * as ort from 'onnxruntime-web/wasm';
import { checkOrt } from './ort-check.ts';
import { runInWorker } from './worker-kit.ts';

runInWorker(2, 'ORT wasm, numThreads = 1', () => checkOrt(ort, 'wasm'));
