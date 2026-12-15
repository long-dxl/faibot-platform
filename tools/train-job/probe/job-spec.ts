// SPDX-License-Identifier: Apache-2.0
// WP-011: thân yêu cầu tạo job thử trên HF Jobs. Trang thử (tools/spikes/oauth-jobs) gọi
// buildProbeJob() rồi POST tới jobCreateUrl(namespace) bằng token OAuth của người dùng.
// Định dạng REST theo huggingface_hub (main 905aee8, 21/11/2026): `_create_job_spec`,
// `_build_expose_payload` ({ ports, portsPublic }, portsPublic là tập con của ports) và
// `Volume.to_dict` ({ type, source, mountPath, revision, readOnly }).
// Một job trả lời câu 1–4:
//   1. tạo job bằng token OAuth;
//   2. token qua `secrets` ghi được file vào repo thử;
//   3. ba đường giao kịch bản: (a) inline trong `command`, (b) tải file ghim revision, (c) mount repo bằng `volumes`;
//   4. WebSocket qua cổng `expose` (cần token, ghi lại trình duyệt bị từ chối thế nào) và cổng `expose_public`
//      (không cần token; xác thực ở thông điệp đầu như bridge).

/** Trần thời gian của job thử (giây). Job tự thoát sớm hơn; HF dừng cứng ở mốc này. */
export const PROBE_TIMEOUT_SECONDS = 600;
/** Cổng chỉ mở qua proxy có xác thực token HF. */
export const PROBE_PORT_AUTH = 8000;
/** Cổng mở công khai, không cần token. */
export const PROBE_PORT_PUBLIC = 8001;
/** Máy chủ echo tự thoát sau ngần này giây, trước trần timeout. */
export const PROBE_SERVER_SECONDS = 480;
/** Phần cứng rẻ nhất. */
export const PROBE_FLAVOR = 'cpu-basic';
/** Image công khai có Python 3.12; không cần pip install. */
export const PROBE_IMAGE = 'python:3.12';
/** Nơi mount repo thử trong container (đường c). */
export const PROBE_MOUNT = '/mnt/probe';

/** Tham số dựng job thử. */
export interface ProbeJobInput {
  /** Repo thử do app tạo ở bước 5 của bài thử OAuth, ví dụ `user/faibotic-probe`. */
  readonly repo: string;
  readonly repoType: 'dataset' | 'model';
  /** Repo thử là riêng tư (bước 5 của bài thử OAuth tạo repo riêng tư). Công khai thì đường b tải không kèm token. */
  readonly repoPrivate: boolean;
  /** Commit chứa `probe/echo_ws.py` đã upload trước (đường b và c ghim theo mã này). */
  readonly scriptRevision: string;
  /** Token OAuth của người dùng; chỉ đi vào `secrets`, không vào lệnh hay biến môi trường thường. */
  readonly token: string;
  /** Nội dung `write_file.py` (đường a). */
  readonly writeFileSource: string;
  /** Chuỗi ngẫu nhiên do trang thử sinh mỗi lần (ví dụ 32 ký tự hex từ `crypto.getRandomValues`). */
  readonly nonce: string;
}

/** Một volume mount vào container. */
export interface JobVolume {
  readonly type: 'dataset' | 'model';
  readonly source: string;
  readonly mountPath: string;
  readonly revision: string;
  readonly readOnly: true;
}

/** Thân yêu cầu POST /api/jobs/{namespace}. */
export interface JobSpec {
  readonly command: string[];
  readonly arguments: string[];
  readonly environment: Record<string, string>;
  readonly secrets: { readonly HF_TOKEN: string };
  readonly flavor: string;
  readonly timeoutSeconds: number;
  readonly dockerImage: string;
  readonly labels: Record<string, string>;
  readonly expose: { readonly ports: number[]; readonly portsPublic: number[] };
  readonly volumes: JobVolume[];
}

/** URL tải một file của repo theo revision ghim. */
export function resolveUrl(
  repo: string,
  repoType: 'dataset' | 'model',
  rev: string,
  path: string,
): string {
  const prefix = repoType === 'dataset' ? 'datasets/' : '';
  return `https://huggingface.co/${prefix}${repo}/resolve/${rev}/${path}`;
}

/** Đường WebSocket của echo: có chuỗi ngẫu nhiên để không đoán được trên cổng công khai. */
export function probeWsPath(nonce: string): string {
  return `/ws/${nonce}`;
}

/** Kịch bản shell chạy trong job; in mốc thời gian để đo khởi động. */
export function probeShellScript(writeFileSource: string): string {
  if (/^PY$/m.test(writeFileSource)) throw new Error('writeFileSource không được chứa dòng "PY"');
  return [
    'set -u',
    'echo "probe start utc=$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)"',
    "cat > /tmp/write_file.py <<'PY'",
    writeFileSource,
    'PY',
    'echo "== q2+q3a: kịch bản inline, token qua secret"',
    'python /tmp/write_file.py || echo "write_file exit=$?"',
    'echo "== q3b: tải kịch bản ghim revision"',
    'python - <<\'PY\' || echo "fetch exit=$?"',
    'import os, urllib.request as u',
    '# Chỉ gắn token khi repo riêng tư; file ở repo công khai tải không cần xác thực.',
    "private = os.environ.get('PROBE_REPO_PRIVATE') == '1'",
    "headers = {'Authorization': 'Bearer ' + os.environ['HF_TOKEN']} if private else {}",
    "req = u.Request(os.environ['PROBE_SCRIPT_URL'], headers=headers)",
    "print('fetch private=' + str(private))",
    "open('/tmp/echo_ws.py', 'wb').write(u.urlopen(req, timeout=60).read())",
    "print('fetch ok')",
    'PY',
    'echo "== q3c: mount repo bằng volumes"',
    `if [ -f ${PROBE_MOUNT}/probe/echo_ws.py ]; then echo "volume ok"; else echo "volume missing"; ls -la ${PROBE_MOUNT} 2>&1 | head -5; fi`,
    `if cmp -s ${PROBE_MOUNT}/probe/echo_ws.py /tmp/echo_ws.py; then echo "volume matches revision"; else echo "volume differs from fetched copy"; fi`,
    'echo "== q4: echo trên cổng expose và expose_public"',
    `[ -f /tmp/echo_ws.py ] || cp ${PROBE_MOUNT}/probe/echo_ws.py /tmp/echo_ws.py`,
    `python /tmp/echo_ws.py ${PROBE_PORT_AUTH} &`,
    `python /tmp/echo_ws.py ${PROBE_PORT_PUBLIC}`,
    'wait',
    'echo "probe end utc=$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)"',
  ].join('\n');
}

/** Dựng thân yêu cầu tạo job thử. */
export function buildProbeJob(input: ProbeJobInput): JobSpec {
  if (!/^[0-9a-f]{32,}$/.test(input.nonce)) throw new Error('nonce phải là chuỗi hex ≥ 32 ký tự');
  return {
    command: ['sh', '-c', probeShellScript(input.writeFileSource)],
    arguments: [],
    environment: {
      PROBE_REPO: input.repo,
      PROBE_REPO_TYPE: input.repoType,
      PROBE_REPO_PRIVATE: input.repoPrivate ? '1' : '0',
      PROBE_SCRIPT_URL: resolveUrl(
        input.repo,
        input.repoType,
        input.scriptRevision,
        'probe/echo_ws.py',
      ),
      PROBE_MAX_SECONDS: String(PROBE_SERVER_SECONDS),
      PROBE_WS_PATH: probeWsPath(input.nonce),
      PROBE_HELLO: `hello-${input.nonce}`,
    },
    // Token OAuth của người dùng đi vào job, có chủ đích: job train thật cũng cần token để đẩy
    // model lên Hub. Token chỉ có scope `jobs` và `contribute-repos` (chỉ ghi repo do app tạo),
    // chỉ đi qua `secrets` (HF không hiện lại giá trị), không nằm trong `command`, `environment`
    // hay `labels`, và các kịch bản thử không in ra log (chỉ in has_token=yes/no).
    secrets: { HF_TOKEN: input.token },
    flavor: PROBE_FLAVOR,
    timeoutSeconds: PROBE_TIMEOUT_SECONDS,
    dockerImage: PROBE_IMAGE,
    labels: { name: 'faibotic-probe' },
    expose: { ports: [PROBE_PORT_AUTH, PROBE_PORT_PUBLIC], portsPublic: [PROBE_PORT_PUBLIC] },
    volumes: [
      {
        type: input.repoType,
        source: input.repo,
        mountPath: PROBE_MOUNT,
        revision: input.scriptRevision,
        readOnly: true,
      },
    ],
  };
}

/** Điểm tạo job. */
export function jobCreateUrl(namespace: string): string {
  return `https://huggingface.co/api/jobs/${namespace}`;
}

/** Điểm huỷ job (dùng khi dọn cuối buổi). */
export function jobCancelUrl(namespace: string, jobId: string): string {
  return `https://huggingface.co/api/jobs/${namespace}/${jobId}/cancel`;
}

/**
 * Địa chỉ WebSocket qua proxy, theo mẫu `https://<job_id>--<port>.hf.jobs` (trường `exposeUrls`
 * của trạng thái job). Cổng `PROBE_PORT_AUTH` đòi token trong header, trình duyệt không gắn được
 * nên kỳ vọng bị từ chối; cổng `PROBE_PORT_PUBLIC` kỳ vọng nối được. Sau khi mở, gửi
 * `hello-<nonce>` làm thông điệp đầu, chờ `ready`, rồi mới gửi 100 thông điệp đo trễ.
 * Echo: sai đường dẫn (nonce) thì trả HTTP 404 nên WebSocket không mở; sai `hello` thì đóng mã 1008.
 */
export function probeWsUrl(jobId: string, port: number, nonce: string): string {
  return `wss://${jobId}--${port}.hf.jobs${probeWsPath(nonce)}`;
}
