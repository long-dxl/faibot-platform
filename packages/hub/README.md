# @faibotic/hub

Đăng nhập Hugging Face, upload làm lại được và tải file từ repo riêng tư. Hợp đồng: C10 (`packages/contracts/src/data/hub.ts`).

## Đăng nhập

Hai chế độ (ADR 0008 mục 9):

- **OAuth PKCE, namespace cá nhân** (mặc định). Scope `openid profile contribute-repos jobs`. Token OAuth bị 403 dưới namespace tổ chức, nên phiên OAuth luôn có `namespace` = tên tài khoản. **Thử nghiệm:** muốn xin quyền tổ chức thì truyền `orgSubs` là mã `sub` 24 hex của tổ chức (tên tổ chức bị HF trả `invalid_request`).
- **Token fine-grained của tổ chức** (nâng cao). `useOrgToken(token, org)` đọc `GET /api/whoami-v2` (không tạo tài nguyên nào), lấy quyền trong `auth.accessToken.fineGrained.scoped[]` ở mục có `entity.type = "org"` trùng tổ chức, rồi kiểm ba quyền: `repo.create`, `repo.write`, `jobs.write`. Thiếu quyền thì ném `hub.missing_permission` với `detail.missing` (vd. `jobs.write`) và không giữ token. Token cổ điển (`read`, `write`) bị từ chối.

Bảng quyền (`ORG_TOKEN_PERMISSIONS`), tên lấy từ enum quyền token tổ chức trong OpenAPI của Hub (tra 21/11/2026):

| Nhu cầu | Quyền fine-grained | Ô trên trang tạo token |
|---|---|---|
| Tạo repo | `repo.write` | Write access to contents/settings of all repos in selected organizations |
| Ghi repo | `repo.write` hoặc `repo.content.write` | như trên |
| Tạo job | `job.write` | Jobs: start and manage Jobs on behalf of selected organizations |

Hai dòng đầu không tách được: enum quyền token tổ chức không có quyền tạo repo riêng và `whoami-v2` chỉ trả enum đó, nên cả hai dựa vào `repo.write` [chưa kiểm `repo.write` có đủ để tạo repo dưới tổ chức không; kiểm bằng `whoami-v2` của token đã chạy được ngày 21/11, bỏ trường token].

Ràng buộc token:
- Token chỉ nằm trong trường riêng của đối tượng `HubAuth`; không ghi `localStorage`, `sessionStorage`, IndexedDB; không vào log hay thông điệp lỗi (`HubError` che mọi chuỗi `hf_…`).
- `accessToken()` trả `HubToken` bọc kín: `String()`, `JSON.stringify`, `console.log` đều ra `hf_***`; chỉ `reveal()` trả token thật, gọi ngay chỗ gắn header hoặc đưa vào `secrets`. `HubError.detail` cũng bị che.
- `HubAuth.fetch` chỉ gắn `Authorization` cho host của Hub. `hubUrl` và các endpoint OAuth đọc từ openid-configuration phải là `https://huggingface.co` hoặc `https://*.hf.co`, nếu không thì bị từ chối.
- v1 không có "ghi nhớ token".
- `code_verifier` và `nonce` nằm trong `PkceStore` do Studio truyền vào (Studio cài bằng `sessionStorage`, vì luật lint cấm web storage trong `packages/`), khoá `PKCE_KEYS`, và bị xoá trong `finally` của `completeOAuth`, kể cả khi lỗi. Mỗi lần đăng nhập sinh giá trị mới.
- Gói tự cài PKCE (giống giao thức `oauthLoginUrl`/`oauthHandleRedirect` của `@huggingface/hub` 2.17.11) thay vì gọi hai hàm đó, vì hai hàm dùng `fetch` toàn cục và mặc định ghi `localStorage`.

## Upload làm lại được

`createHubClient({ auth }).upload({ repo, files, commitMessage })`:
1. Tạo repo nếu chưa có (mặc định riêng tư).
2. Hỏi Hub file đã có (`paths-info`), so sha256 (LFS/xet) hoặc mã blob git; trùng thì bỏ qua.
3. Chia thành commit nhỏ (mặc định 50 file hoặc 512 MB); commit xong là phần đó an toàn.
4. Mất mạng, 5xx, 429: chờ lùi dần rồi thử lại (mặc định 5 lần), hỏi lại Hub trước khi thử để không tạo commit trùng khi commit đã vào mà mất phản hồi. Hết lượt thì ném `hub.network` có `retryable`; gọi lại `upload` với cùng danh sách thì chỉ gửi phần còn thiếu.

Gửi commit dùng `commitIter` của `@huggingface/hub` 2.17.11 (MIT, 5,0 MB unpacked, đã có trong lockfile từ bài thử OAuth), tải lười bằng `import()`. Thư viện tự lo file thường, LFS, multipart và xet; object LFS mà Hub đã có thì không gửi lại.

Giới hạn: để so với Hub, file trùng cỡ với bản trên Hub được đọc trọn vào bộ nhớ để băm (Web Crypto không băm theo luồng). File video v3 thường vài chục MB nên chấp nhận được; file trên 1 GB cần băm theo luồng (việc sau).

## Test

Mọi test chạy trên Hub giả (`@faibotic/hub/testing`, `FakeHub`), không gọi Hub thật. Hub giả làm OAuth PKCE (kiểm S256), `whoami-v2` có quyền fine-grained, tạo repo, `paths-info`, preupload, lô LFS kiểu `basic`, commit NDJSON, `resolve` cho repo riêng tư, và tiêm lỗi mạng hoặc mã HTTP.

```sh
pnpm vitest run --project @faibotic/hub
pnpm lint
```
