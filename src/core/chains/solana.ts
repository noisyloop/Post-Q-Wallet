/**
 * Minimal Solana support: JSON-RPC, legacy-message compilation, SPL token
 * transfers and signing of externally built (swap) transactions.
 *
 * Implemented directly on @noble/@scure primitives instead of @solana/web3.js
 * to keep the dependency surface small and auditable.
 */
import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { base58, base64, hex } from '@scure/base';
import { getChain, TOKENS, type Token } from './registry';

export const SYSTEM_PROGRAM = '11111111111111111111111111111111';
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';

// ---------- encoding helpers ----------

export const encodeCompactU16 = (n: number): number[] => {
  const out: number[] = [];
  let v = n;
  for (;;) {
    let b = v & 0x7f;
    v >>= 7;
    if (v === 0) { out.push(b); return out; }
    b |= 0x80;
    out.push(b);
  }
};

export const decodeCompactU16 = (bytes: Uint8Array, offset: number): [value: number, size: number] => {
  let value = 0;
  for (let i = 0; i < 3; i++) {
    const b = bytes[offset + i];
    value |= (b & 0x7f) << (7 * i);
    if ((b & 0x80) === 0) return [value, i + 1];
  }
  throw new Error('Invalid compact-u16');
};

export const u64le = (n: bigint): Uint8Array => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
};

export const concat = (...parts: (Uint8Array | number[])[]): Uint8Array => {
  const len = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

export const isOnCurve = (pk: Uint8Array): boolean => {
  try { ed25519.ExtendedPoint.fromHex(pk); return true; } catch { return false; }
};

/** Program-derived address search (findProgramAddress). */
export const findProgramAddress = (seeds: Uint8Array[], programId: string): [string, number] => {
  const pid = base58.decode(programId);
  const marker = new TextEncoder().encode('ProgramDerivedAddress');
  for (let bump = 255; bump >= 0; bump--) {
    const h = sha256(concat(...seeds, [bump], pid, marker));
    if (!isOnCurve(h)) return [base58.encode(h), bump];
  }
  throw new Error('Unable to find a viable program address');
};

export const associatedTokenAddress = (owner: string, mint: string): string =>
  findProgramAddress([base58.decode(owner), base58.decode(TOKEN_PROGRAM), base58.decode(mint)], ATA_PROGRAM)[0];

// ---------- message compilation ----------

export interface AccountMeta { pubkey: string; isSigner: boolean; isWritable: boolean }
export interface Instruction { programId: string; keys: AccountMeta[]; data: Uint8Array }

export const compileLegacyMessage = (feePayer: string, recentBlockhash: string, ixs: Instruction[]): Uint8Array => {
  const metas = new Map<string, { s: boolean; w: boolean }>();
  const touch = (k: string, s: boolean, w: boolean) => {
    const m = metas.get(k) ?? { s: false, w: false };
    metas.set(k, { s: m.s || s, w: m.w || w });
  };
  touch(feePayer, true, true);
  for (const ix of ixs) {
    for (const k of ix.keys) touch(k.pubkey, k.isSigner, k.isWritable);
    touch(ix.programId, false, false);
  }
  const entries = [...metas.entries()];
  const rank = ([k, m]: [string, { s: boolean; w: boolean }]) =>
    k === feePayer ? -1 : m.s && m.w ? 0 : m.s ? 1 : m.w ? 2 : 3;
  // Same deterministic ordering as @solana/web3.js: role first, then pubkey.
  entries.sort((a, b) => rank(a) - rank(b) || (rank(a) === -1 ? 0 : a[0].localeCompare(b[0], 'en', {
    localeMatcher: 'best fit', usage: 'sort', sensitivity: 'variant', ignorePunctuation: false, numeric: false, caseFirst: 'lower',
  })));
  const keys = entries.map(([k]) => k);
  const header = [
    entries.filter(([, m]) => m.s).length,
    entries.filter(([, m]) => m.s && !m.w).length,
    entries.filter(([, m]) => !m.s && !m.w).length,
  ];
  const idx = (k: string) => keys.indexOf(k);
  const compiledIxs = ixs.map((ix) => concat(
    [idx(ix.programId)],
    encodeCompactU16(ix.keys.length), ix.keys.map((k) => idx(k.pubkey)),
    encodeCompactU16(ix.data.length), ix.data,
  ));
  return concat(
    header,
    encodeCompactU16(keys.length), ...keys.map((k) => base58.decode(k)),
    base58.decode(recentBlockhash),
    encodeCompactU16(ixs.length), ...compiledIxs,
  );
};

export const systemTransferIx = (from: string, to: string, lamports: bigint): Instruction => ({
  programId: SYSTEM_PROGRAM,
  keys: [{ pubkey: from, isSigner: true, isWritable: true }, { pubkey: to, isSigner: false, isWritable: true }],
  data: concat([2, 0, 0, 0], u64le(lamports)),
});

/** CreateIdempotent: no-op if the token account already exists. */
export const createAtaIdempotentIx = (payer: string, owner: string, mint: string): Instruction => ({
  programId: ATA_PROGRAM,
  keys: [
    { pubkey: payer, isSigner: true, isWritable: true },
    { pubkey: associatedTokenAddress(owner, mint), isSigner: false, isWritable: true },
    { pubkey: owner, isSigner: false, isWritable: false },
    { pubkey: mint, isSigner: false, isWritable: false },
    { pubkey: SYSTEM_PROGRAM, isSigner: false, isWritable: false },
    { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
  ],
  data: new Uint8Array([1]),
});

export const splTransferIxs = (owner: string, to: string, mint: string, amount: bigint, decimals: number): Instruction[] => {
  const src = associatedTokenAddress(owner, mint);
  const dst = associatedTokenAddress(to, mint);
  return [
    createAtaIdempotentIx(owner, to, mint),
    {
      programId: TOKEN_PROGRAM,
      keys: [
        { pubkey: src, isSigner: false, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: dst, isSigner: false, isWritable: true },
        { pubkey: owner, isSigner: true, isWritable: false },
      ],
      data: concat([12], u64le(amount), [decimals]), // TransferChecked
    },
  ];
};

export const signLegacyMessage = (priv: Uint8Array, message: Uint8Array): Uint8Array =>
  concat(encodeCompactU16(1), ed25519.sign(message, priv), message);

/** Public key (base58) for an ed25519 private key. */
export const solPubkey = (priv: Uint8Array): string => base58.encode(ed25519.getPublicKey(priv));

/**
 * Sign a legacy message with several keys (fee payer + freshly generated
 * account keypairs). Signatures are placed in the order of the message's
 * signer accounts; every required signer must be provided.
 */
export const signLegacyMessageMulti = (message: Uint8Array, privs: Uint8Array[]): Uint8Array => {
  const required = message[0];
  const [, keyLen] = decodeCompactU16(message, 3);
  const byPub = new Map(privs.map((p) => [solPubkey(p), p]));
  const sigs: Uint8Array[] = [];
  for (let i = 0; i < required; i++) {
    const off = 3 + keyLen + i * 32;
    const pk = base58.encode(message.slice(off, off + 32));
    const priv = byPub.get(pk);
    if (!priv) throw new Error(`Missing signer ${pk}`);
    sigs.push(ed25519.sign(message, priv));
  }
  return concat(encodeCompactU16(required), ...sigs, message);
};

export const TX_SIZE_LIMIT = 1232;

/**
 * Sign a serialized (legacy or v0) transaction produced by a swap API.
 * Verifies the fee payer is our own key and that we are the only required
 * signer before adding a signature.
 */
export const signSerializedTransaction = (priv: Uint8Array, txBytes: Uint8Array): Uint8Array => {
  const [numSigs, sigLen] = decodeCompactU16(txBytes, 0);
  const msgStart = sigLen + numSigs * 64;
  const message = txBytes.slice(msgStart);
  let o = 0;
  if (message[0] & 0x80) {
    if ((message[0] & 0x7f) !== 0) throw new Error('Unsupported Solana transaction version');
    o = 1;
  }
  const requiredSigs = message[o];
  const [numKeys, keyLen] = decodeCompactU16(message, o + 3);
  if (numKeys < 1 || requiredSigs !== numSigs) throw new Error('Malformed Solana transaction');
  const feePayer = message.slice(o + 3 + keyLen, o + 3 + keyLen + 32);
  const ours = ed25519.getPublicKey(priv);
  if (base58.encode(feePayer) !== base58.encode(ours)) throw new Error('Transaction fee payer is not this wallet');
  if (requiredSigs !== 1) throw new Error('Transaction requires additional signers — refusing to sign');
  const out = txBytes.slice();
  out.set(ed25519.sign(message, priv), sigLen);
  return out;
};

// ---------- RPC ----------

let rpcId = 0;
export const solRpc = async <T>(method: string, params: unknown[]): Promise<T> => {
  const res = await fetch(getChain('solana').rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  if (!res.ok) throw new Error(`Solana RPC ${res.status}`);
  const j = await res.json();
  if (j.error) throw new Error(j.error.message ?? 'Solana RPC error');
  return j.result as T;
};

export const solanaBalances = async (owner: string): Promise<Map<Token, bigint>> => {
  const out = new Map<Token, bigint>();
  for (const t of TOKENS.filter((x) => x.chainId === 'solana')) {
    if (!t.address) {
      const r = await solRpc<{ value: number }>('getBalance', [owner, { commitment: 'confirmed' }]);
      out.set(t, BigInt(r.value));
    } else {
      const r = await solRpc<{ value: { account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }[] }>(
        'getTokenAccountsByOwner', [owner, { mint: t.address }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
      out.set(t, r.value.reduce((s, a) => s + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n));
    }
  }
  return out;
};

export const solanaLatestBlockhash = async (): Promise<string> =>
  (await solRpc<{ value: { blockhash: string } }>('getLatestBlockhash', [{ commitment: 'finalized' }])).value.blockhash;

export const solanaSendRaw = (tx: Uint8Array): Promise<string> =>
  solRpc<string>('sendTransaction', [base64.encode(tx), { encoding: 'base64', preflightCommitment: 'confirmed' }]);

export const buildSolanaTransfer = async (priv: Uint8Array, token: Token, to: string, amount: bigint): Promise<Uint8Array> => {
  const owner = base58.encode(ed25519.getPublicKey(priv));
  const ixs = token.address ? splTransferIxs(owner, to, token.address, amount, token.decimals) : [systemTransferIx(owner, to, amount)];
  const msg = compileLegacyMessage(owner, await solanaLatestBlockhash(), ixs);
  return signLegacyMessage(priv, msg);
};

export const solanaRentExempt = (bytes: number): Promise<number> => solRpc<number>('getMinimumBalanceForRentExemption', [bytes]);

/** Dry-run a signed transaction; throws with program logs if it would fail. */
export const solanaSimulate = async (tx: Uint8Array): Promise<void> => {
  const r = await solRpc<{ value: { err: unknown; logs?: string[] } }>('simulateTransaction', [
    base64.encode(tx), { encoding: 'base64', sigVerify: true, commitment: 'confirmed' },
  ]);
  if (r.value.err) {
    const log = (r.value.logs ?? []).filter((l) => /error|failed/i.test(l)).slice(-2).join(' | ');
    throw new Error(`Simulation failed: ${JSON.stringify(r.value.err)}${log ? ` — ${log}` : ''}`);
  }
};

export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';

/** What a simulated transaction would take from the wallet. */
export interface SimulatedOutflow {
  /** Net SOL lost by the wallet (main account plus wrapped SOL in its token accounts). */
  lamports: bigint;
  /** Net loss of the swap's source token, across all of the wallet's accounts for that mint. */
  tokens: bigint;
  /** Token accounts that lose any other token. */
  otherTokensOut: string[];
  /** Accounts whose control would change: owner, delegate, close authority, or the main account's program owner. */
  authorityChanges: string[];
}

type SimAcc = { lamports: number; owner?: string; data: [string, string] } | null;

/** Max accounts one simulateTransaction call can report on. */
const MAX_WATCHED = 64;

const parseTokenAccount = (acc: SimAcc) => {
  if (!acc) return null;
  const d = base64.decode(acc.data[0]);
  // SPL token account: mint 0..32 | owner 32..64 | amount 64..72 | delegate COption 72..108 |
  // state 108 | isNative COption 109..121 | delegatedAmount 121..129 | closeAuthority COption 129..165
  if (d.length < 165) return null;
  const v = new DataView(d.buffer, d.byteOffset);
  return {
    mint: base58.encode(d.slice(0, 32)),
    owner: base58.encode(d.slice(32, 64)),
    amount: v.getBigUint64(64, true),
    delegate: hex.encode(d.slice(72, 108)),
    closeAuthority: hex.encode(d.slice(129, 165)),
  };
};

/**
 * Simulate a signed transaction and report everything it would take from
 * `owner`: SOL, the `mint` token, any other token it holds, and any change of
 * control over its accounts. Throws if simulation fails. Used to bound what a
 * third-party (swap API) transaction can do, since its instructions aren't decoded.
 */
export const solanaSimulateOutflow = async (tx: Uint8Array, owner: string, mint?: string): Promise<SimulatedOutflow> => {
  const listed = await Promise.all([TOKEN_PROGRAM, TOKEN_2022_PROGRAM].map((programId) =>
    solRpc<{ value: { pubkey: string }[] }>('getTokenAccountsByOwner', [owner, { programId }, { encoding: 'base64', commitment: 'confirmed' }])));
  const tokenAccounts = [...new Set([...(mint ? [associatedTokenAddress(owner, mint)] : []), ...listed.flatMap((l) => l.value.map((a) => a.pubkey))])];
  if (tokenAccounts.length + 1 > MAX_WATCHED) throw new Error('Too many token accounts to verify this transaction');
  const watch = [owner, ...tokenAccounts];

  const pre = await solRpc<{ value: SimAcc[] }>('getMultipleAccounts', [watch, { encoding: 'base64', commitment: 'confirmed' }]);
  const r = await solRpc<{ value: { err: unknown; accounts?: SimAcc[] } }>('simulateTransaction', [
    base64.encode(tx), { encoding: 'base64', sigVerify: true, commitment: 'confirmed', accounts: { encoding: 'base64', addresses: watch } },
  ]);
  if (r.value.err) throw new Error(`Simulation failed: ${JSON.stringify(r.value.err)}`);
  const post = r.value.accounts;
  if (!post || post.length !== watch.length || pre.value.length !== watch.length) throw new Error('Simulation did not report account changes');

  const authorityChanges: string[] = [];
  const otherTokensOut: string[] = [];
  let lamports = BigInt(pre.value[0]?.lamports ?? 0) - BigInt(post[0]?.lamports ?? 0);
  if (post[0] && post[0].owner !== undefined && post[0].owner !== SYSTEM_PROGRAM) authorityChanges.push(owner);
  let tokens = 0n;

  for (let i = 1; i < watch.length; i++) {
    const a = parseTokenAccount(pre.value[i]);
    if (!a || a.owner !== owner) continue; // not (yet) one of our token accounts
    const b = parseTokenAccount(post[i]);
    const lost = a.amount - (b && b.mint === a.mint ? b.amount : 0n);
    if (b && (b.owner !== a.owner || b.delegate !== a.delegate || b.closeAuthority !== a.closeAuthority || b.mint !== a.mint)) {
      authorityChanges.push(watch[i]);
    }
    if (lost <= 0n) continue;
    if (a.mint === mint) tokens += lost;
    else if (a.mint === WSOL_MINT) lamports += lost;
    else otherTokensOut.push(watch[i]);
  }
  return { lamports, tokens, otherTokensOut, authorityChanges };
};

const wait = (ms: number) => new Promise((res) => setTimeout(res, ms));

/** Poll until the signature is confirmed; throws on failure or timeout. */
export const solanaConfirm = async (sig: string, timeoutMs = 75_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await solRpc<{ value: ({ err: unknown; confirmationStatus?: string } | null)[] }>('getSignatureStatuses', [[sig]]);
    const st = r.value[0];
    if (st?.err) throw new Error(`Transaction failed: ${JSON.stringify(st.err)}`);
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return;
    await wait(1500);
  }
  throw new Error('Transaction not confirmed in time — check the explorer before retrying');
};

export const solanaTokenBalance = async (owner: string, mint: string): Promise<bigint> => {
  try {
    const r = await solRpc<{ value: { amount: string } }>('getTokenAccountBalance', [associatedTokenAddress(owner, mint), { commitment: 'confirmed' }]);
    return BigInt(r.value.amount);
  } catch {
    return 0n;
  }
};
