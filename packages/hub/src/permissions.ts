// SPDX-License-Identifier: Apache-2.0
// Kiểm ba quyền (tạo repo, ghi repo, tạo job) mà không tạo tài nguyên thật.
// - Token dán tay: đọc `GET /api/whoami-v2`, trường `auth.accessToken.fineGrained.scoped[]`
//   (entity + permissions), theo schema OpenAPI của Hub (huggingface.co/.well-known/openapi.json, tra 21/11/2026).
// - OAuth: suy từ scope được cấp (tài liệu OAuth của HF).
import {
  HUB_CAPABILITIES,
  type CapabilityCheck,
  type CapabilitySource,
  type HubCapability,
} from './contracts.ts';

/**
 * Quyền fine-grained (theo tổ chức) đủ cho từng nhu cầu. Tên quyền lấy từ enum quyền token của tổ chức
 * trong OpenAPI của Hub (huggingface.co/.well-known/openapi.json, tra 21/11/2026): `repo.content.read`,
 * `repo.contribute.write`, `repo.write`, `job.write`, `org.read`, `org.write`, …
 *
 * `repo.create` và `repo.write` KHÔNG tách được: enum quyền token tổ chức không có quyền tạo repo riêng
 * (`repo.create` chỉ có trong nhật ký kiểm toán, không phải quyền token), và `whoami-v2` chỉ trả danh sách
 * quyền đó. Vì vậy cả hai cùng dựa vào `repo.write` (ô "Write access to contents/settings of all repos in
 * selected organizations"). [chưa kiểm] `repo.write` có đủ để tạo repo dưới tổ chức không: lần chạy thật
 * 21/11 tạo được repo bằng token có ba ô đã chọn, nhưng chưa ghi lại tên quyền; kiểm bằng `whoami-v2` của
 * token đó (bỏ trường token). Nếu Hub trả 403 khi tạo repo dù có `repo.write`, `upload` báo
 * `hub.forbidden_namespace`.
 */
export const ORG_TOKEN_PERMISSIONS: Readonly<Record<HubCapability, readonly string[]>> = {
  'repo.create': ['repo.write'],
  'repo.write': ['repo.write', 'repo.content.write'],
  'jobs.write': ['job.write'],
};

/** Scope OAuth đủ cho từng nhu cầu (dưới namespace cá nhân). */
export const OAUTH_SCOPE_PERMISSIONS: Readonly<Record<HubCapability, readonly string[]>> = {
  'repo.create': ['contribute-repos', 'manage-repos'],
  'repo.write': ['contribute-repos', 'write-repos'],
  'jobs.write': ['jobs'],
};

function check<S extends CapabilitySource>(
  have: ReadonlySet<string>,
  table: Readonly<Record<HubCapability, readonly string[]>>,
  source: S,
): CapabilityCheck<S> {
  const granted = {} as Record<HubCapability, boolean>;
  const missing: HubCapability[] = [];
  for (const cap of HUB_CAPABILITIES) {
    const ok = table[cap].some((p) => have.has(p));
    granted[cap] = ok;
    if (!ok) missing.push(cap);
  }
  return { granted, missing, source };
}

/** Quyền theo scope OAuth được cấp. */
export function capabilitiesFromScopes(scopes: readonly string[]): CapabilityCheck<'oauth-scope'> {
  return check(new Set(scopes), OAUTH_SCOPE_PERMISSIONS, 'oauth-scope');
}

/** Phần của phản hồi `whoami-v2` mà gói dùng. Trường lạ bị bỏ qua. */
export interface WhoAmIV2 {
  readonly name?: unknown;
  readonly type?: unknown;
  readonly orgs?: unknown;
  readonly auth?: {
    readonly type?: unknown;
    readonly accessToken?: {
      readonly role?: unknown;
      readonly fineGrained?: { readonly scoped?: unknown };
    };
  };
}

/** Tổ chức trong `whoami-v2`: `name`, `id` (24 hex). */
export function orgsFromWhoAmI(who: WhoAmIV2): { name: string; sub: string }[] {
  if (!Array.isArray(who.orgs)) return [];
  const out: { name: string; sub: string }[] = [];
  for (const o of who.orgs as unknown[]) {
    if (typeof o !== 'object' || o === null) continue;
    const { name, id } = o as { name?: unknown; id?: unknown };
    if (typeof name === 'string' && typeof id === 'string') out.push({ name, sub: id });
  }
  return out;
}

/** Vai trò token theo `whoami-v2`: `fineGrained`, `write`, `read`, …; `null` khi không đọc được. */
export function tokenRole(who: WhoAmIV2): string | null {
  const role = who.auth?.accessToken?.role;
  return typeof role === 'string' ? role : null;
}

/**
 * Quyền của token fine-grained ở một tổ chức. Chỉ tính mục `scoped` có `entity.type === 'org'` và
 * trùng tên hoặc mã của tổ chức; quyền ở repo lẻ hay ở tài khoản cá nhân không tính.
 */
export function capabilitiesFromWhoAmI(
  who: WhoAmIV2,
  org: { name: string; sub: string | null },
): CapabilityCheck<'whoami-v2'> {
  const have = new Set<string>();
  const scoped = who.auth?.accessToken?.fineGrained?.scoped;
  if (Array.isArray(scoped)) {
    for (const item of scoped as unknown[]) {
      if (typeof item !== 'object' || item === null) continue;
      const { entity, permissions } = item as { entity?: unknown; permissions?: unknown };
      if (typeof entity !== 'object' || entity === null || !Array.isArray(permissions)) continue;
      const e = entity as { type?: unknown; name?: unknown; _id?: unknown };
      if (e.type !== 'org') continue;
      const sameName =
        typeof e.name === 'string' && e.name.toLowerCase() === org.name.toLowerCase();
      const sameId = org.sub !== null && e._id === org.sub;
      if (!sameName && !sameId) continue;
      for (const p of permissions as unknown[]) if (typeof p === 'string') have.add(p);
    }
  }
  return check(have, ORG_TOKEN_PERMISSIONS, 'whoami-v2');
}
