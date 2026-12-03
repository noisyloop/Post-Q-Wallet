import { afterEach, describe, expect, it, vi } from 'vitest';
import { base58, base64, hex } from '@scure/base';
import { findToken, getChain, lifiTokenAddress } from '../src/core/chains/registry';
import { hasBlocker, hasWarning, LIFI_DIAMOND, memoNamesRecipient, validateQuote } from '../src/core/swap/validate';
import { createLiveBackend, signBtcPsbt } from '../src/core/backend/live';
import { decodeLifiCall, encodeLifiBridgeCall, encodeLifiSwapCall, NON_EVM_RECEIVER } from '../src/core/swap/lifiCalldata';
import { checkNetworkFee } from '../src/core/chains/evm';
import { mnemonicToSeed, withPrivateKey } from '../src/core/keyring';
import * as btc from '@scure/btc-signer';
import { secp256k1 } from '@noble/curves/secp256k1';
import { bytesToHex, type Hex } from 'viem';
import { associatedTokenAddress, solanaSimulateOutflow } from '../src/core/chains/solana';
import type { QuoteRequest, SwapQuote } from '../src/core/swap/types';
import { createDemoBackend } from '../src/core/backend/demo';

const EVM = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94';
const SOL = 'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk';

const req = (over: Partial<QuoteRequest> = {}): QuoteRequest => ({
  from: findToken('arbitrum:native')!,
  to: findToken('solana:native')!,
  fromAmount: 10n ** 17n,
  fromAddress: EVM,
  toAddress: SOL,
  slippage: 0.005,
  ...over,
});

/** Diamond calldata a correct LI.FI quote for `r` would carry. */
const dataFor = (r: QuoteRequest, over: Partial<Parameters<typeof encodeLifiBridgeCall>[0]> = {}, extra?: Hex): Hex => {
  const toC = getChain(r.to.chainId);
  if (getChain(r.from.chainId).family !== 'evm') return '0x';
  if (r.from.chainId === r.to.chainId) return encodeLifiSwapCall(r.toAddress, 995_000_000n);
  return encodeLifiBridgeCall({
    bridge: 'mayan', sendingAssetId: lifiTokenAddress(r.from), receiver: toC.family === 'evm' ? r.toAddress : NON_EVM_RECEIVER,
    minAmount: r.fromAmount, destinationChainId: BigInt(toC.lifiId), hasSourceSwaps: false, hasDestinationCall: false, ...over,
  }, extra ?? (toC.family === 'solana' ? bytesToHex(base58.decode(r.toAddress)) : '0x'));
};

const quoteFor = (r: QuoteRequest, over: Partial<SwapQuote> = {}): SwapQuote => ({
  id: 'q', from: r.from, to: r.to, fromAmount: r.fromAmount, toAmount: 1_000_000_000n, toAmountMin: 995_000_000n,
  fromAddress: r.fromAddress, toAddress: r.toAddress, toolName: 'Mayan', route: ['Mayan'], durationSec: 40,
  feeUsd: 0.3, gasUsd: 0.05, fromUsd: 384, toUsd: 383, slippage: r.slippage, approvalAddress: undefined,
  tx: { kind: 'evm', chainId: getChain(r.from.chainId).evmChainId!, to: LIFI_DIAMOND, data: dataFor(r), value: r.fromAmount },
  echo: {
    fromChainId: getChain(r.from.chainId).lifiId, toChainId: getChain(r.to.chainId).lifiId,
    fromToken: lifiTokenAddress(r.from), toToken: lifiTokenAddress(r.to), fromAmount: r.fromAmount.toString(),
    fromAddress: r.fromAddress, toAddress: r.toAddress,
  },
  fetchedAt: Date.now(),
  request: r,
  ...over,
});

const failing = (q: SwapQuote, r: QuoteRequest) => validateQuote(q, r).filter((c) => c.level === 'block').map((c) => c.label);

describe('swap quote validation', () => {
  it('accepts a well-formed quote', () => {
    const r = req();
    const c = validateQuote(quoteFor(r), r);
    expect(hasBlocker(c)).toBe(false);
    expect(hasWarning(c)).toBe(false);
  });

  it('blocks an unknown router contract', () => {
    const r = req();
    const q = quoteFor(r);
    q.tx = { ...(q.tx as Extract<SwapQuote['tx'], { kind: 'evm' }>), to: '0x000000000000000000000000000000000000dEaD' };
    expect(failing(q, r)).toContain('Contract is the verified LI.FI router');
  });

  it('blocks a quote that delivers to someone else', () => {
    const r = req();
    const q = quoteFor(r, { echo: { ...quoteFor(r).echo, toAddress: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM' } });
    expect(failing(q, r)).toContain('Funds are delivered to your wallet');
  });

  it('blocks a wrong chain id or changed amount', () => {
    const r = req();
    const q = quoteFor(r);
    q.tx = { ...(q.tx as Extract<SwapQuote['tx'], { kind: 'evm' }>), chainId: 1 };
    expect(failing(q, r)).toContain('Correct network');
    const q2 = quoteFor(r, { echo: { ...quoteFor(r).echo, fromAmount: '1' } });
    expect(failing(q2, r)).toContain('Route matches your request');
  });

  it('blocks an unknown approval spender for ERC-20 swaps', () => {
    const r = req({ from: findToken('arbitrum:0xaf88d065e77c8cC2239327C5EDb3A432268e5831')! });
    const q = quoteFor(r, { approvalAddress: '0x000000000000000000000000000000000000bEEF' });
    q.tx = { ...(q.tx as Extract<SwapQuote['tx'], { kind: 'evm' }>), value: 0n };
    expect(failing(q, r)).toContain('Exact-amount approval only');
  });

  it('blocks an excessive slippage floor and expired quotes', () => {
    const r = req();
    expect(failing(quoteFor(r, { toAmountMin: 900_000_000n }), r)).toContain('Minimum received within slippage');
    expect(failing(quoteFor(r, { fetchedAt: Date.now() - 120_000 }), r)).toContain('Quote is fresh');
  });

  it('warns on moderate and blocks on severe price impact', () => {
    const r = req();
    expect(hasWarning(validateQuote(quoteFor(r, { toUsd: 360 }), r))).toBe(true);
    expect(failing(quoteFor(r, { toUsd: 200 }), r)).toContain('Price impact acceptable');
  });

  it('demo backend quotes pass every safety check', async () => {
    const b = createDemoBackend();
    const cases: [string, string, bigint][] = [
      ['ethereum:native', 'solana:native', 10n ** 17n],
      ['solana:native', 'base:native', 10n ** 9n],
      ['bitcoin:native', 'ethereum:native', 10n ** 6n],
      ['base:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 'arbitrum:native', 250n * 10n ** 6n],
    ];
    for (const [f, t, fromAmount] of cases) {
      const from = findToken(f)!;
      const to = findToken(t)!;
      const accts = { evm: EVM, solana: SOL, bitcoin: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu' };
      const r: QuoteRequest = { from, to, fromAmount, slippage: 0.005, fromAddress: accts[getChain(from.chainId).family], toAddress: accts[getChain(to.chainId).family] };
      const q = await b.quote(r);
      expect(validateQuote(q, r).filter((c) => c.level !== 'ok')).toEqual([]);
    }
  });

  it('validates against the stored request, not the API echo (no self-validation)', () => {
    const r = req();
    // A tampered quote whose echo, top-level fields and slippage all agree with each other.
    const evil = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
    const q = quoteFor(r, { toAddress: evil, slippage: 0.9, toAmountMin: 1n, echo: { ...quoteFor(r).echo, toAddress: evil } });
    expect(failing(q, q.request)).toEqual(expect.arrayContaining(['Funds are delivered to your wallet', 'Minimum received within slippage']));
  });

  it('flags native coin attached to a token swap and blocks oversized native fees', () => {
    const usdc = req({ from: findToken('arbitrum:0xaf88d065e77c8cC2239327C5EDb3A432268e5831')!, fromAmount: 100n * 10n ** 6n });
    const q = quoteFor(usdc, { approvalAddress: LIFI_DIAMOND });
    q.tx = { ...(q.tx as Extract<SwapQuote['tx'], { kind: 'evm' }>), value: 10n ** 18n };
    const c = validateQuote(q, usdc);
    expect(c.find((x) => x.label === 'Bridge messaging fee')?.level).toBe('warn');

    const r = req();
    const big = quoteFor(r);
    big.tx = { ...(big.tx as Extract<SwapQuote['tx'], { kind: 'evm' }>), value: r.fromAmount * 2n };
    expect(failing(big, r)).toContain('Bridge messaging fee');
    const small = quoteFor(r);
    small.tx = { ...(small.tx as Extract<SwapQuote['tx'], { kind: 'evm' }>), value: r.fromAmount + r.fromAmount / 20n };
    expect(validateQuote(small, r).find((x) => x.label === 'Bridge messaging fee')?.level).toBe('warn');
  });

  it('requires a Bitcoin bridge memo to name the destination and a valid deposit address', () => {
    const r = req({ from: findToken('bitcoin:native')!, to: findToken('ethereum:native')!, fromAmount: 10n ** 6n,
      fromAddress: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', toAddress: EVM });
    const deposit = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
    const ok = quoteFor(r, { tx: { kind: 'bitcoin', to: deposit, value: r.fromAmount, memo: `=:ETH.ETH:${EVM.toLowerCase()}:0/1/0` } });
    expect(failing(ok, r)).toEqual([]);
    const redirected = quoteFor(r, { tx: { kind: 'bitcoin', to: deposit, value: r.fromAmount, memo: '=:ETH.ETH:0x000000000000000000000000000000000000dEaD' } });
    expect(failing(redirected, r)).toContain('Bridge memo pays your wallet');
    const badAddr = quoteFor(r, { tx: { kind: 'bitcoin', to: 'bc1qnotanaddress', value: r.fromAmount, memo: `=:ETH.ETH:${EVM}` } });
    expect(failing(badAddr, r)).toContain('Valid Bitcoin deposit address');
  });

  it('recognises destination addresses inside hex-encoded memos', () => {
    expect(memoNamesRecipient(`0x01${EVM.slice(2).toLowerCase()}ff`, EVM)).toBe(true);
    expect(memoNamesRecipient(`02${hex.encode(base58.decode(SOL))}`, SOL)).toBe(true);
    expect(memoNamesRecipient('0x0102030405', EVM)).toBe(false);
  });
});

describe('live swap execution guards', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('refuses to sign a quote whose request names another wallet', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const r = req();
    const q = quoteFor(r, { request: { ...r, toAddress: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM' } });
    const signer = { accounts: { evm: EVM, solana: SOL, bitcoin: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu' }, withKey: vi.fn() };
    await expect(createLiveBackend().executeSwap(q, signer, () => {})).rejects.toThrow(/does not belong/);
    expect(signer.withKey).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const OTHER_MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
  const ATTACKER = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';

  /** 165-byte SPL token account. */
  const tokenAcct = (mint: string, amount: bigint, opts: { owner?: string; delegate?: string } = {}) => {
    const d = new Uint8Array(165);
    d.set(base58.decode(mint), 0);
    d.set(base58.decode(opts.owner ?? SOL), 32);
    new DataView(d.buffer).setBigUint64(64, amount, true);
    if (opts.delegate) { d[72] = 1; d.set(base58.decode(opts.delegate), 76); }
    return { lamports: 2_039_280, owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: [base64.encode(d), 'base64'] };
  };
  const wallet = (lamports: number, owner = '11111111111111111111111111111111') => ({ lamports, owner, data: ['', 'base64'] });

  /** Stub the RPC with one extra token account (OTHER_MINT) besides the source ATA. */
  const stubRpc = (pre: unknown[], post: unknown[]) => {
    const calls: { method: string; params: unknown[] }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      const { method, params } = JSON.parse(init.body);
      calls.push({ method, params });
      const result = method === 'getTokenAccountsByOwner'
        ? { value: (params[1] as { programId: string }).programId.startsWith('Tokenkeg') ? [{ pubkey: 'OtherTokenAcct1111111111111111111111111111111' }] : [] }
        : method === 'getMultipleAccounts' ? { value: pre } : { value: { err: null, accounts: post } };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
    }));
    return calls;
  };

  it('measures SOL and token outflow of a Solana transaction by simulation', async () => {
    const calls = stubRpc(
      [wallet(5_000_000_000), tokenAcct(MINT, 1_000_000n), tokenAcct(OTHER_MINT, 50n)],
      [wallet(4_990_000_000), tokenAcct(MINT, 400_000n), tokenAcct(OTHER_MINT, 50n)]);
    const out = await solanaSimulateOutflow(new Uint8Array([1, 2, 3]), SOL, MINT);
    expect(out).toEqual({ lamports: 10_000_000n, tokens: 600_000n, otherTokensOut: [], authorityChanges: [] });
    const sim = calls.find((c) => c.method === 'simulateTransaction')!;
    expect((sim.params[1] as { accounts: { addresses: string[] } }).accounts.addresses)
      .toEqual([SOL, associatedTokenAddress(SOL, MINT), 'OtherTokenAcct1111111111111111111111111111111']);
  });

  it('reports other tokens taken and changes of account control', async () => {
    stubRpc(
      [wallet(5_000_000_000), tokenAcct(MINT, 1_000_000n), tokenAcct(OTHER_MINT, 50n)],
      [wallet(5_000_000_000, 'AttackerProgram11111111111111111111111111111'), tokenAcct(MINT, 1_000_000n, { delegate: ATTACKER }), tokenAcct(OTHER_MINT, 0n)]);
    const out = await solanaSimulateOutflow(new Uint8Array([1]), SOL, MINT);
    expect(out.otherTokensOut).toEqual(['OtherTokenAcct1111111111111111111111111111111']);
    expect(out.authorityChanges).toEqual([SOL, associatedTokenAddress(SOL, MINT)]);
  });
});

describe('LI.FI calldata checks', () => {
  it('decodes bridge and swap calls and rejects junk', () => {
    const r = req();
    expect(decodeLifiCall(dataFor(r), true)).toMatchObject({ kind: 'bridge', receiver: NON_EVM_RECEIVER, destinationChainId: BigInt(getChain('solana').lifiId) });
    expect(decodeLifiCall(encodeLifiSwapCall(EVM, 5n), false)).toEqual({ kind: 'swap', receiver: EVM, minAmountOut: 5n });
    expect(decodeLifiCall('0x', true)).toBeNull();
    expect(decodeLifiCall(`0x4630a0d8${'ff'.repeat(64)}`, true)).toBeNull();
  });

  it('blocks calldata that pays someone else, even when the API echo looks right', () => {
    const r = req();
    const evilSol = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
    const q = quoteFor(r);
    q.tx = { ...(q.tx as Extract<SwapQuote['tx'], { kind: 'evm' }>), data: dataFor(r, {}, bytesToHex(base58.decode(evilSol))) };
    expect(failing(q, r)).toContain('Bridge pays your wallet');

    const toArb = req({ to: findToken('base:native')!, toAddress: EVM });
    const q2 = quoteFor(toArb);
    q2.tx = { ...(q2.tx as Extract<SwapQuote['tx'], { kind: 'evm' }>), data: dataFor(toArb, { receiver: '0x000000000000000000000000000000000000dEaD' }) };
    expect(failing(q2, toArb)).toContain('Bridge pays your wallet');
    expect(failing(quoteFor(toArb), toArb)).toEqual([]);
  });

  it('blocks a wrong destination chain, wrong asset, junk data and huge gas limits', () => {
    const r = req();
    const evm = (data: Hex, gasLimit?: bigint) => {
      const q = quoteFor(r);
      q.tx = { ...(q.tx as Extract<SwapQuote['tx'], { kind: 'evm' }>), data, gasLimit };
      return failing(q, r);
    };
    expect(evm(dataFor(r, { destinationChainId: 1n }))).toContain('Bridge targets the right chain');
    expect(evm(dataFor(r, { sendingAssetId: '0x000000000000000000000000000000000000bEEF' }))).toContain('Bridge sends the right asset');
    expect(evm('0xdeadbeef')).toContain('Swap instructions decoded');
    expect(evm(dataFor(r), 30_000_000n)).toContain('Gas limit is reasonable');
    expect(evm(dataFor(r), 800_000n)).toEqual([]);
  });

  it('checks receiver and on-chain minimum of same-chain swaps', () => {
    const r = req({ to: findToken('arbitrum:0xaf88d065e77c8cC2239327C5EDb3A432268e5831')!, toAddress: EVM });
    const withData = (data: Hex) => {
      const q = quoteFor(r);
      q.tx = { ...(q.tx as Extract<SwapQuote['tx'], { kind: 'evm' }>), data };
      return failing(q, r);
    };
    expect(withData(encodeLifiSwapCall(EVM, 995_000_000n))).toEqual([]);
    expect(withData(encodeLifiSwapCall('0x000000000000000000000000000000000000dEaD', 995_000_000n))).toContain('Swap pays your wallet');
    expect(withData(encodeLifiSwapCall(EVM, 1n))).toContain('On-chain minimum matches quote');
  });

  it('warns when funds pass through a destination contract that names the user', () => {
    const r = req({ to: findToken('base:native')!, toAddress: EVM });
    const q = quoteFor(r);
    q.tx = { ...(q.tx as Extract<SwapQuote['tx'], { kind: 'evm' }>),
      data: dataFor(r, { receiver: '0x00000000000000000000000000000000000c0ffe', hasDestinationCall: true }, `0x${'00'.repeat(12)}${EVM.slice(2)}`) };
    const c = validateQuote(q, r);
    expect(hasBlocker(c)).toBe(false);
    expect(c.find((x) => x.label === 'Destination swap verified')?.level).toBe('warn');
  });
});

describe('network fee ceiling', () => {
  it('refuses fee parameters above the chain limit', () => {
    expect(() => checkNetworkFee('arbitrum', 1_000_000n, 1_000_000_000n)).not.toThrow(); // 0.001 ETH
    expect(() => checkNetworkFee('arbitrum', 1_000_000n, 100_000_000_000n)).toThrow(/above this wallet's limit/); // 0.1 ETH
    expect(() => checkNetworkFee('ethereum', 21_000n, 0n)).toThrow(/Invalid/);
    expect(() => checkNetworkFee('solana', 1n, 1n)).toThrow(/No fee ceiling/);
  });
});

describe('PSBT signing', () => {
  it('requires bridge OP_RETURN memos to name the destination', async () => {
    const seed = mnemonicToSeed('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
    const psbtFor = (priv: Uint8Array, memo: string) => {
      const ours = btc.p2wpkh(secp256k1.getPublicKey(priv, true), btc.NETWORK);
      const tx = new btc.Transaction({ allowUnknownOutputs: true });
      tx.addInput({ txid: 'a'.repeat(64), index: 0, witnessUtxo: { script: ours.script, amount: 100_000n } });
      tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 50_000n, btc.NETWORK);
      tx.addOutput({ script: btc.Script.encode(['RETURN', new TextEncoder().encode(memo)]), amount: 0n });
      tx.addOutput({ script: ours.script, amount: 49_000n });
      return hex.encode(tx.toPSBT());
    };
    await withPrivateKey(seed, 'bitcoin', (k) => {
      expect(signBtcPsbt(k, psbtFor(k, `=:ETH.ETH:${EVM}`), 50_000n, EVM)).toMatch(/^[0-9a-f]+$/);
      expect(() => signBtcPsbt(k, psbtFor(k, '=:ETH.ETH:0x000000000000000000000000000000000000dEaD'), 50_000n, EVM)).toThrow(/memo/);
    });
  });

});


describe('evmSendRaw against a stubbed RPC', () => {
  afterEach(() => vi.unstubAllGlobals());

  const stubEvmRpc = (gasPriceWei: bigint) => {
    const sent: string[] = [];
    const methods: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      const one = (m: { id: number; method: string; params: unknown[] }) => {
        methods.push(m.method);
        const hexn = (n: bigint) => `0x${n.toString(16)}`;
        const result = ({
          eth_chainId: hexn(42161n),
          eth_getTransactionCount: '0x0',
          eth_estimateGas: hexn(21_000n),
          eth_maxPriorityFeePerGas: hexn(gasPriceWei / 10n),
          eth_gasPrice: hexn(gasPriceWei),
          eth_getBlockByNumber: { baseFeePerGas: hexn(gasPriceWei), number: '0x1', hash: `0x${'11'.repeat(32)}`, timestamp: '0x1', transactions: [] },
          eth_sendRawTransaction: `0x${'ab'.repeat(32)}`,
        } as Record<string, unknown>)[m.method];
        if (m.method === 'eth_sendRawTransaction') sent.push((m.params as string[])[0]);
        return { jsonrpc: '2.0', id: m.id, result };
      };
      return new Response(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)));
    }));
    return { sent, methods };
  };

  it('signs and broadcasts when the fee is within the ceiling', async () => {
    const { evmSendRaw } = await import('../src/core/chains/evm');
    const { sent } = stubEvmRpc(100_000_000n); // 0.1 gwei
    const seed = mnemonicToSeed('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
    const h = await withPrivateKey(seed, 'evm', (k) => evmSendRaw(k, { chainId: 'arbitrum', to: EVM as Hex, value: 1n }));
    expect(h).toBe(`0x${'ab'.repeat(32)}`);
    expect(sent).toHaveLength(1);
  });

  it('refuses to sign when the RPC quotes an absurd fee', async () => {
    const { evmSendRaw } = await import('../src/core/chains/evm');
    const { sent } = stubEvmRpc(10n ** 15n); // 1,000,000 gwei
    const seed = mnemonicToSeed('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
    await expect(withPrivateKey(seed, 'evm', (k) => evmSendRaw(k, { chainId: 'arbitrum', to: EVM as Hex, value: 1n })))
      .rejects.toThrow(/above this wallet's limit/);
    expect(sent).toHaveLength(0);
  });
});
