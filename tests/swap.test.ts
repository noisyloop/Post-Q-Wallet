import { afterEach, describe, expect, it, vi } from 'vitest';
import { base58, base64, hex } from '@scure/base';
import { findToken, getChain, lifiTokenAddress } from '../src/core/chains/registry';
import { hasBlocker, hasWarning, LIFI_DIAMOND, memoNamesRecipient, validateQuote } from '../src/core/swap/validate';
import { createLiveBackend } from '../src/core/backend/live';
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

const quoteFor = (r: QuoteRequest, over: Partial<SwapQuote> = {}): SwapQuote => ({
  id: 'q', from: r.from, to: r.to, fromAmount: r.fromAmount, toAmount: 1_000_000_000n, toAmountMin: 995_000_000n,
  fromAddress: r.fromAddress, toAddress: r.toAddress, toolName: 'Mayan', route: ['Mayan'], durationSec: 40,
  feeUsd: 0.3, gasUsd: 0.05, fromUsd: 384, toUsd: 383, slippage: r.slippage, approvalAddress: undefined,
  tx: { kind: 'evm', chainId: getChain(r.from.chainId).evmChainId!, to: LIFI_DIAMOND, data: '0x', value: r.fromAmount },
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

  it('measures SOL and token outflow of a Solana transaction by simulation', async () => {
    const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const tokenAcct = (amount: bigint) => {
      const d = new Uint8Array(165);
      new DataView(d.buffer).setBigUint64(64, amount, true);
      return { lamports: 2_039_280, data: [base64.encode(d), 'base64'] };
    };
    const calls: { method: string; params: unknown[] }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      const { method, params } = JSON.parse(init.body);
      calls.push({ method, params });
      const result = method === 'getMultipleAccounts'
        ? { value: [{ lamports: 5_000_000_000, data: ['', 'base64'] }, tokenAcct(1_000_000n)] }
        : { value: { err: null, accounts: [{ lamports: 4_990_000_000, data: ['', 'base64'] }, tokenAcct(400_000n)] } };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
    }));
    const out = await solanaSimulateOutflow(new Uint8Array([1, 2, 3]), SOL, mint);
    expect(out).toEqual({ lamports: 10_000_000n, tokens: 600_000n });
    expect(calls[0].params[0]).toEqual([SOL, associatedTokenAddress(SOL, mint)]);
    expect(calls[1].method).toBe('simulateTransaction');
  });
});

