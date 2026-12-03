import { describe, expect, it } from 'vitest';
import { base64 } from '@scure/base';
import { scryptAsync } from '@noble/hashes/scrypt';
import {
  decryptVault, encryptVault, isVaultBlob, KDF_PARAMS, loadVault, lockoutRemaining, needsUpgrade, openVault, recordUnlockFailure,
  resetUnlockFailures, saveVault, WrongPasswordError, type Storage, type VaultBlobV1, type VaultBlobV2,
} from '../src/core/vault';

const memStorage = (): Storage => {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
};

const PW = 'correct horse battery';
const PHRASE24 = Array(23).fill('abandon').concat('art').join(' ');
const PHRASE12 = Array(11).fill('abandon').concat('about').join(' ');

/** Reproduces the v1 format exactly as earlier releases wrote it. */
const legacyEncryptV1 = async (secret: string, password: string): Promise<VaultBlobV1> => {
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const raw = await scryptAsync(new TextEncoder().encode(password.normalize('NFKC')), salt, { ...KDF_PARAMS, dkLen: 32, maxmem: 2 ** 30 });
  const key = await crypto.subtle.importKey('raw', raw as Uint8Array<ArrayBuffer>, { name: 'AES-GCM' }, false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode('post-q-wallet/vault/v1') }, key, new TextEncoder().encode(secret)));
  return { v: 1, kdf: { name: 'scrypt', ...KDF_PARAMS, salt: base64.encode(salt) }, cipher: { name: 'AES-256-GCM', iv: base64.encode(iv) }, ct: base64.encode(ct) };
};

const flip = (b64: string, i = 0) => {
  const b = base64.decode(b64);
  b[i] ^= 1;
  return base64.encode(b);
};

describe('vault v2', async () => {
  // One expensive encryption shared by the read-only checks below.
  const blob = await encryptVault(PHRASE24, PW);

  it('writes the v2 format with production KDF parameters', () => {
    expect(blob.v).toBe(2);
    expect(blob.kdf).toMatchObject({ name: 'scrypt', N: 2 ** 17, r: 8, p: 1 });
    expect(base64.decode(blob.kdf.salt)).toHaveLength(32);
    expect(base64.decode(blob.cipher.iv)).toHaveLength(12);
    expect(base64.decode(blob.kc)).toHaveLength(32);
    expect(needsUpgrade(blob)).toBe(false);
  });

  it('round-trips a secret', async () => {
    expect(await decryptVault(blob, PW)).toBe(PHRASE24);
  });

  it('rejects a wrong password', async () => {
    await expect(decryptVault(blob, 'wrong-password')).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it('pads so 12- and 24-word phrases have the same ciphertext length', async () => {
    const short = await encryptVault(PHRASE12, PW);
    expect(base64.decode(short.ct).length).toBe(base64.decode(blob.ct).length);
    expect(base64.decode(blob.ct).length).toBe(256 + 16);
  });

  it('uses fresh salt and IV each time', async () => {
    const b = await encryptVault(PHRASE24, PW);
    expect(b.kdf.salt).not.toBe(blob.kdf.salt);
    expect(b.cipher.iv).not.toBe(blob.cipher.iv);
    expect(b.kc).not.toBe(blob.kc);
    expect(b.ct).not.toBe(blob.ct);
  });

  it('detects tampering with ciphertext, IV or key commitment', async () => {
    await expect(decryptVault({ ...blob, ct: flip(blob.ct) }, PW)).rejects.toBeInstanceOf(WrongPasswordError);
    await expect(decryptVault({ ...blob, ct: flip(blob.ct, 271) }, PW)).rejects.toBeInstanceOf(WrongPasswordError);
    await expect(decryptVault({ ...blob, cipher: { ...blob.cipher, iv: flip(blob.cipher.iv) } }, PW)).rejects.toBeInstanceOf(WrongPasswordError);
    await expect(decryptVault({ ...blob, kc: flip(blob.kc) }, PW)).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it('fails with the right password if any header field is changed', async () => {
    await expect(decryptVault({ ...blob, kdf: { ...blob.kdf, p: 2 } }, PW)).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it('refuses downgraded, oversized or malformed parameters before running the KDF', async () => {
    const bad: unknown[] = [
      { ...blob, kdf: { ...blob.kdf, N: 2 ** 14 } },
      { ...blob, kdf: { ...blob.kdf, N: 2 ** 22 } },
      { ...blob, kdf: { ...blob.kdf, N: 3 * 2 ** 16 } },
      { ...blob, kdf: { ...blob.kdf, r: 1 } },
      { ...blob, kdf: { ...blob.kdf, p: 64 } },
      { ...blob, kdf: { ...blob.kdf, salt: base64.encode(new Uint8Array(8)) } },
      { ...blob, cipher: { ...blob.cipher, iv: base64.encode(new Uint8Array(16)) } },
      { ...blob, kc: 'not base64!' },
      { ...blob, ct: base64.encode(new Uint8Array(100)) },
      { ...blob, v: 3 },
    ];
    for (const b of bad) {
      expect(isVaultBlob(b)).toBe(false);
      await expect(decryptVault(b, PW)).rejects.toThrow(/unsupported/);
    }
    await expect(encryptVault('x', PW, { N: 2 ** 10, r: 8, p: 1 })).rejects.toThrow(/Unsupported/);
  });

  it('persists and loads only well-formed blobs', () => {
    const s = memStorage();
    expect(loadVault(s)).toBeNull();
    saveVault(s, blob);
    expect(loadVault(s)).toEqual(blob);
    s.setItem('pqw.vault.v1', '{"v":2}');
    expect(loadVault(s)).toBeNull();
  });
});

describe('vault v1 compatibility', () => {
  it('decrypts a v1 vault and upgrades it to v2 on unlock', async () => {
    const v1 = await legacyEncryptV1(PHRASE24, PW);
    expect(isVaultBlob(v1)).toBe(true);
    expect(needsUpgrade(v1)).toBe(true);
    const { secret, upgraded } = await openVault(v1, PW);
    expect(secret).toBe(PHRASE24);
    expect(upgraded?.v).toBe(2);
    expect(await decryptVault(upgraded as VaultBlobV2, PW)).toBe(PHRASE24);
    expect((await openVault(upgraded as VaultBlobV2, PW)).upgraded).toBeNull();
    await expect(openVault(v1, 'wrong-password')).rejects.toBeInstanceOf(WrongPasswordError);
  });

  it('refuses a v1 vault with weakened KDF parameters', () => {
    expect(isVaultBlob({ v: 1, kdf: { name: 'scrypt', N: 2 ** 14, r: 8, p: 1, salt: base64.encode(new Uint8Array(32)) },
      cipher: { name: 'AES-256-GCM', iv: base64.encode(new Uint8Array(12)) }, ct: base64.encode(new Uint8Array(64)) })).toBe(false);
  });
});

describe('unlock throttling', () => {
  it('throttles repeated unlock failures with exponential back-off', () => {
    const s = memStorage();
    const t = 1_000_000;
    for (let i = 0; i < 3; i++) recordUnlockFailure(s, t);
    expect(lockoutRemaining(s, t)).toBe(0);
    recordUnlockFailure(s, t);
    expect(lockoutRemaining(s, t)).toBe(2000);
    recordUnlockFailure(s, t);
    expect(lockoutRemaining(s, t)).toBe(4000);
    for (let i = 0; i < 20; i++) recordUnlockFailure(s, t);
    expect(lockoutRemaining(s, t)).toBe(15 * 60_000);
    resetUnlockFailures(s);
    expect(lockoutRemaining(s, t)).toBe(0);
  });
});
