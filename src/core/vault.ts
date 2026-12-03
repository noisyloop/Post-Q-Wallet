/**
 * Encrypted vault for the recovery phrase.
 *
 * Format v2 (written by this version):
 *
 *   ikm     = scrypt(NFKC(password), salt, N=2^17, r=8, p=1, dkLen=32)
 *   encKey  = HKDF-SHA256(ikm, salt, "post-q-wallet/vault/v2/enc")      (32 bytes)
 *   commit  = HKDF-SHA256(ikm, salt, "post-q-wallet/vault/v2/commit")   (32 bytes, stored as `kc`)
 *   aad     = canonical header (version, KDF name + params + salt, cipher, IV, kc)
 *   ct      = AES-256-GCM(encKey, iv, pad(mnemonic), aad)
 *
 *  - Key separation: the AES key and the stored commitment come from
 *    independent HKDF outputs, so neither reveals the other.
 *  - Key commitment: AES-GCM alone is not key-committing (one ciphertext can
 *    be made to decrypt under several keys). Checking `kc` first binds the
 *    ciphertext to exactly one password-derived key.
 *  - Every header field is authenticated as associated data, so no parameter,
 *    salt, IV or version byte can be changed without detection.
 *  - The plaintext is padded to a 256-byte block, so the ciphertext no longer
 *    reveals whether the phrase has 12 or 24 words, or how long its words are.
 *
 * Format v1 (scrypt -> AES-256-GCM, constant AAD) is still accepted for
 * reading and is re-encrypted as v2 on the next successful unlock.
 *
 * All primitives are symmetric with 256-bit keys and keep >=128-bit security
 * against known quantum attacks (Grover), so the vault at rest is
 * post-quantum safe. The AES key is imported into WebCrypto as
 * non-extractable and every raw key buffer is wiped immediately.
 */
import { scryptAsync } from '@noble/hashes/scrypt';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import { base64 } from '@scure/base';

export interface KdfParams { N: number; r: number; p: number }

export interface VaultBlobV1 {
  v: 1;
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string };
  cipher: { name: 'AES-256-GCM'; iv: string };
  ct: string;
}

export interface VaultBlobV2 {
  v: 2;
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string };
  cipher: { name: 'AES-256-GCM'; iv: string };
  /** Key commitment (base64, 32 bytes). */
  kc: string;
  ct: string;
}

export type VaultBlob = VaultBlobV1 | VaultBlobV2;

export const VAULT_VERSION = 2;
export const KDF_PARAMS: KdfParams = { N: 2 ** 17, r: 8, p: 1 };

/**
 * Accepted KDF parameter range. The floor stops an attacker with storage
 * write access from planting a cheap-to-crack vault; the ceiling stops a
 * planted vault from hanging or crashing the tab with an enormous KDF.
 */
const KDF_BOUNDS = { minN: 2 ** 17, maxN: 2 ** 18, r: 8, maxP: 4 } as const;

const SALT_LEN = 32;
const IV_LEN = 12;
const KC_LEN = 32;
const TAG_LEN = 16;
const PAD_BLOCK = 256;
const MAX_PT = 4 * PAD_BLOCK;

const V1_AAD = new TextEncoder().encode('post-q-wallet/vault/v1');
const V2_LABEL = 'post-q-wallet/vault/v2';
const INFO_ENC = new TextEncoder().encode(`${V2_LABEL}/enc`);
const INFO_COMMIT = new TextEncoder().encode(`${V2_LABEL}/commit`);

const subtle = (): SubtleCrypto => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('WebCrypto unavailable (a secure context / HTTPS is required)');
  return s;
};

const isPow2 = (n: number) => Number.isSafeInteger(n) && n > 1 && (n & (n - 1)) === 0;

export const kdfParamsOk = (p: Partial<KdfParams>): p is KdfParams =>
  typeof p.N === 'number' && typeof p.r === 'number' && typeof p.p === 'number' &&
  isPow2(p.N) && p.N >= KDF_BOUNDS.minN && p.N <= KDF_BOUNDS.maxN &&
  p.r === KDF_BOUNDS.r && Number.isInteger(p.p) && p.p >= 1 && p.p <= KDF_BOUNDS.maxP;

const decodeB64 = (s: unknown, len?: number): Uint8Array | null => {
  if (typeof s !== 'string') return null;
  try {
    const b = base64.decode(s);
    return len === undefined || b.length === len ? b : null;
  } catch {
    return null;
  }
};

/** Constant-time byte comparison. */
const ctEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
};

const scryptIkm = async (password: string, salt: Uint8Array, p: KdfParams): Promise<Uint8Array> => {
  const pw = new TextEncoder().encode(password.normalize('NFKC'));
  try {
    return await scryptAsync(pw, salt, { ...p, dkLen: 32, maxmem: 2 ** 30 });
  } finally {
    pw.fill(0);
  }
};

const importAesKey = async (raw: Uint8Array): Promise<CryptoKey> => {
  try {
    return await subtle().importKey('raw', raw as Uint8Array<ArrayBuffer>, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  } finally {
    raw.fill(0);
  }
};

/** scrypt -> HKDF split into a non-extractable AES key and a key commitment. */
const deriveV2 = async (password: string, salt: Uint8Array, p: KdfParams): Promise<{ key: CryptoKey; commit: Uint8Array }> => {
  const ikm = await scryptIkm(password, salt, p);
  try {
    const commit = hkdf(sha256, ikm, salt, INFO_COMMIT, KC_LEN);
    const key = await importAesKey(hkdf(sha256, ikm, salt, INFO_ENC, 32));
    return { key, commit };
  } finally {
    ikm.fill(0);
  }
};

/** Canonical, unambiguous encoding of every v2 header field. */
const v2Aad = (b: Omit<VaultBlobV2, 'ct'>): Uint8Array<ArrayBuffer> =>
  new TextEncoder().encode([
    V2_LABEL, `v=${b.v}`, `kdf=${b.kdf.name}`, `N=${b.kdf.N}`, `r=${b.kdf.r}`, `p=${b.kdf.p}`, `salt=${b.kdf.salt}`,
    `cipher=${b.cipher.name}`, `iv=${b.cipher.iv}`, `kc=${b.kc}`,
  ].join('\n')) as Uint8Array<ArrayBuffer>;

/** [u16 big-endian length][secret][zero padding] up to a multiple of PAD_BLOCK. */
const pad = (secret: Uint8Array): Uint8Array => {
  const len = Math.ceil((secret.length + 2) / PAD_BLOCK) * PAD_BLOCK;
  if (len > MAX_PT) throw new Error('Secret is too long for the vault');
  const out = new Uint8Array(len);
  out[0] = secret.length >> 8;
  out[1] = secret.length & 0xff;
  out.set(secret, 2);
  return out;
};

const unpad = (padded: Uint8Array): Uint8Array => {
  if (padded.length < 2) throw new Error('Vault is corrupted');
  const n = (padded[0] << 8) | padded[1];
  if (n > padded.length - 2) throw new Error('Vault is corrupted');
  return padded.slice(2, 2 + n);
};

export const encryptVault = async (secret: string, password: string, params: KdfParams = KDF_PARAMS): Promise<VaultBlobV2> => {
  if (!kdfParamsOk(params)) throw new Error('Unsupported KDF parameters');
  const salt = crypto.getRandomValues(new Uint8Array(SALT_LEN));
  const iv = crypto.getRandomValues(new Uint8Array(IV_LEN));
  const { key, commit } = await deriveV2(password, salt, params);
  const header: Omit<VaultBlobV2, 'ct'> = {
    v: 2,
    kdf: { name: 'scrypt', N: params.N, r: params.r, p: params.p, salt: base64.encode(salt) },
    cipher: { name: 'AES-256-GCM', iv: base64.encode(iv) },
    kc: base64.encode(commit),
  };
  commit.fill(0);
  const raw = new TextEncoder().encode(secret);
  const pt = pad(raw);
  raw.fill(0);
  try {
    const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: v2Aad(header), tagLength: 128 }, key, pt as Uint8Array<ArrayBuffer>));
    return { ...header, ct: base64.encode(ct) };
  } finally {
    pt.fill(0);
  }
};

export class WrongPasswordError extends Error {
  constructor() {
    super('Incorrect password');
  }
}

const isBlobV1 = (x: unknown): x is VaultBlobV1 => {
  const b = x as VaultBlobV1;
  return !!b && b.v === 1 && b.kdf?.name === 'scrypt' && b.cipher?.name === 'AES-256-GCM' &&
    kdfParamsOk(b.kdf) && !!decodeB64(b.kdf.salt, SALT_LEN) && !!decodeB64(b.cipher.iv, IV_LEN) &&
    (decodeB64(b.ct)?.length ?? 0) > TAG_LEN;
};

const isBlobV2 = (x: unknown): x is VaultBlobV2 => {
  const b = x as VaultBlobV2;
  if (!b || b.v !== 2 || b.kdf?.name !== 'scrypt' || b.cipher?.name !== 'AES-256-GCM' || !kdfParamsOk(b.kdf)) return false;
  if (!decodeB64(b.kdf.salt, SALT_LEN) || !decodeB64(b.cipher.iv, IV_LEN) || !decodeB64(b.kc, KC_LEN)) return false;
  const ct = decodeB64(b.ct);
  return !!ct && ct.length > TAG_LEN && (ct.length - TAG_LEN) % PAD_BLOCK === 0 && ct.length - TAG_LEN <= MAX_PT;
};

/** True for any blob this version can decrypt. Weak, oversized or malformed blobs are refused. */
export const isVaultBlob = (x: unknown): x is VaultBlob => isBlobV1(x) || isBlobV2(x);

/** True when the blob should be re-encrypted with the current format and parameters. */
export const needsUpgrade = (b: VaultBlob): boolean =>
  b.v !== VAULT_VERSION || b.kdf.N < KDF_PARAMS.N || b.kdf.p < KDF_PARAMS.p;

const aesOpen = async (key: CryptoKey, iv: Uint8Array, ct: Uint8Array, aad: Uint8Array): Promise<Uint8Array> => {
  try {
    return new Uint8Array(await subtle().decrypt(
      { name: 'AES-GCM', iv: iv as Uint8Array<ArrayBuffer>, additionalData: aad as Uint8Array<ArrayBuffer>, tagLength: 128 },
      key, ct as Uint8Array<ArrayBuffer>));
  } catch {
    // Wrong password and tampered bytes look the same on purpose.
    throw new WrongPasswordError();
  }
};

export const decryptVault = async (blob: unknown, password: string): Promise<string> => {
  let pt: Uint8Array;
  if (isBlobV2(blob)) {
    const salt = base64.decode(blob.kdf.salt);
    const { key, commit } = await deriveV2(password, salt, blob.kdf);
    const ok = ctEqual(commit, base64.decode(blob.kc));
    commit.fill(0);
    if (!ok) throw new WrongPasswordError();
    const padded = await aesOpen(key, base64.decode(blob.cipher.iv), base64.decode(blob.ct), v2Aad(blob));
    try {
      pt = unpad(padded);
    } finally {
      padded.fill(0);
    }
  } else if (isBlobV1(blob)) {
    const key = await importAesKey(await scryptIkm(password, base64.decode(blob.kdf.salt), blob.kdf));
    pt = await aesOpen(key, base64.decode(blob.cipher.iv), base64.decode(blob.ct), V1_AAD);
  } else {
    throw new Error('Vault is corrupted or uses unsupported parameters');
  }
  const s = new TextDecoder('utf-8', { fatal: true }).decode(pt);
  pt.fill(0);
  return s;
};

/**
 * Decrypt, and if the blob uses an older format or weaker parameters,
 * also return a freshly encrypted replacement (new salt and IV) to store.
 */
export const openVault = async (blob: VaultBlob, password: string): Promise<{ secret: string; upgraded: VaultBlobV2 | null }> => {
  const secret = await decryptVault(blob, password);
  const upgraded = needsUpgrade(blob) ? await encryptVault(secret, password) : null;
  return { secret, upgraded };
};

// ---------- persistence + brute-force throttling ----------

/** Storage key name is historical; it holds v1 or v2 blobs. */
const VAULT_KEY = 'pqw.vault.v1';
const LOCKOUT_KEY = 'pqw.lockout';

export interface Storage {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

export const loadVault = (s: Storage): VaultBlob | null => {
  const raw = s.getItem(VAULT_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return isVaultBlob(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

export const saveVault = (s: Storage, blob: VaultBlob) => s.setItem(VAULT_KEY, JSON.stringify(blob));
export const clearVault = (s: Storage) => {
  s.removeItem(VAULT_KEY);
  s.removeItem(LOCKOUT_KEY);
};

interface Lockout { fails: number; until: number }

const readLockout = (s: Storage): Lockout => {
  try {
    const l = JSON.parse(s.getItem(LOCKOUT_KEY) ?? '') as Lockout;
    if (Number.isFinite(l.fails) && Number.isFinite(l.until) && l.fails >= 0) return l;
  } catch { /* fallthrough */ }
  return { fails: 0, until: 0 };
};

/** Milliseconds the user must wait before another unlock attempt. */
export const lockoutRemaining = (s: Storage, now = Date.now()): number => Math.max(0, readLockout(s).until - now);

export const recordUnlockFailure = (s: Storage, now = Date.now()): void => {
  const l = readLockout(s);
  const fails = l.fails + 1;
  // 3 free attempts, then exponential backoff capped at 15 minutes.
  const delay = fails <= 3 ? 0 : Math.min(15 * 60_000, 1000 * 2 ** (fails - 3));
  s.setItem(LOCKOUT_KEY, JSON.stringify({ fails, until: now + delay }));
};

export const resetUnlockFailures = (s: Storage) => s.removeItem(LOCKOUT_KEY);
