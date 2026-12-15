// SPDX-License-Identifier: Apache-2.0
// WP-505 rollout trên twin bằng runtime giả (`VITE_STUDIO_RUNTIME=fake`, C5 rollout bản giả). Các ca ở
// `e2e/rollout-cases.ts`, chạy cả trên runtime thật ở `e2e/rollout.spec.ts`.
import { rolloutTests } from '../rollout-cases.ts';

rolloutTests('runtime giả');
