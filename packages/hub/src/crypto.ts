// SPDX-License-Identifier: Apache-2.0
// PKCE (RFC 7636, S256) và mã băm để so file với Hub. Chỉ dùng Web Crypto, không phụ thuộc thêm.

/** Base64url không đệm. */
export function base64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Chuỗi ngẫu nhiên base64url từ `bytes` byte của `crypto.getRandomValues`. */
export function randomString(bytes: number): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** `code_challenge` = base64url(SHA-256(`code_verifier`)). */
export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

function hex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** SHA-256 hex của nội dung; trùng `lfs.oid` mà Hub báo cho file LFS/xet. */
export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', data));
}

/** Mã blob git (`sha1("blob <size>\0" + nội dung)`); trùng `oid` mà Hub báo cho file thường. */
export async function gitBlobOid(data: ArrayBuffer): Promise<string> {
  const head = new TextEncoder().encode(`blob ${data.byteLength}\0`);
  const all = new Uint8Array(head.byteLength + data.byteLength);
  all.set(head, 0);
  all.set(new Uint8Array(data), head.byteLength);
  return hex(await crypto.subtle.digest('SHA-1', all));
}
