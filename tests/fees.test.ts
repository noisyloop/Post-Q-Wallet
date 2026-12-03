import { afterEach, describe, expect, it, vi } from 'vitest';
import * as btc from '@scure/btc-signer';
import { base64, hex } from '@scure/base';
import { btcSelectionFee, estimateLiveFee, psbtFee, SOL_SWAP_OVERHEAD_LAMPORTS } from '../src/core/fees';
import { findToken } from '../src/core/chains/registry';
import type { SwapQuote } from '../src/core/swap/types';
import { LIFI_DIAMOND } from '../src/core/swap/validate';

const ACCTS = {
  evm: '0x9858EfFD232B4033E47d90003D41EC34EcaEda94',
  solana: 'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk',
  bitcoin: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
};
const hexn = (n: bigint) => `0x${n.toString(16)}`;

/** JSON-RPC stub: `handlers[method](params)` gives the result. */
const stubRpc = (handlers: Record<string, (params: unknown[]) => unknown>) => {
  const seen: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    const one = (m: { id: number; method: string; params: unknown[] }) => {
      seen.push(m.method);
      const h = handlers[m.method];
      if (!h) return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `no stub for ${m.method}` } };
      return { jsonrpc: '2.0', id: m.id, result: h(m.params) };
    };
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)));
  }));
  return seen;
};

const evmRpc = (baseFee: bigint, opts: { allowance?: bigint; estimateGas?: bigint | 'revert' } = {}) => stubRpc({
  eth_chainId: () => hexn(42161n),
  eth_getBlockByNumber: () => ({ baseFeePerGas: hexn(baseFee), number: '0x1', hash: `0x${'11'.repeat(32)}`, timestamp: '0x1', transactions: [] }),
  eth_maxPriorityFeePerGas: () => hexn(baseFee / 10n),
  eth_estimateGas: (p) => {
    const data = ((p[0] as { data?: string }).data ?? '').slice(0, 10);
    if (opts.estimateGas === 'revert' && data !== '0x095ea7b3') throw new Error('revert');
    return hexn(data === '0x095ea7b3' ? 46_000n : typeof opts.estimateGas === 'bigint' ? opts.estimateGas : 21_000n);
  },
  eth_call: () => `0x${(opts.allowance ?? 0n).toString(16).padStart(64, '0')}`,
});

describe('EVM fee estimates', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('estimates a native send with expected, worst case and the chain limit', async () => {
    evmRpc(100_000_000n); // 0.1 gwei base fee
    const fee = await estimateLiveFee({ kind: 'send', token: findToken('arbitrum:native')!, to: ACCTS.evm, amount: 1n }, ACCTS);
    expect(fee.chainId).toBe('arbitrum');
    expect(fee.txCount).toBe(1);
    expect(fee.expected).toBe(21_000n * 110_000_000n); // base + priority
    expect(fee.max).toBeGreaterThanOrEqual(fee.expected);
    expect(fee.limit).toBe(5n * 10n ** 15n);
    expect(fee.overLimit).toBe(false);
  });

  it('flags a fee the signer would refuse', async () => {
    evmRpc(10n ** 15n);
    const fee = await estimateLiveFee({ kind: 'send', token: findToken('arbitrum:native')!, to: ACCTS.evm, amount: 1n }, ACCTS);
    expect(fee.overLimit).toBe(true);
  });

  it('adds the approval and falls back when swap gas cannot be estimated yet', async () => {
    evmRpc(100_000_000n, { allowance: 0n, estimateGas: 'revert' });
    const usdc = findToken('arbitrum:0xaf88d065e77c8cC2239327C5EDb3A432268e5831')!;
    const quote = {
      from: usdc, to: findToken('base:native')!, approvalAddress: LIFI_DIAMOND,
      request: { from: usdc, to: findToken('base:native')!, fromAmount: 100n, fromAddress: ACCTS.evm, toAddress: ACCTS.evm, slippage: 0.005 },
      tx: { kind: 'evm', chainId: 42161, to: LIFI_DIAMOND, data: '0x4630a0d8', value: 0n },
    } as unknown as SwapQuote;
    const fee = await estimateLiveFee({ kind: 'swap', quote }, ACCTS);
    expect(fee.txCount).toBe(2);
    expect(fee.expected).toBe((46_000n + 500_000n) * 110_000_000n);
    expect(fee.note).toMatch(/approval/);
  });
});

describe('Solana fee estimates', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('adds token-account rent when the recipient has no USDC account', async () => {
    stubRpc({ getAccountInfo: () => ({ value: null }), getMinimumBalanceForRentExemption: () => 2_039_280 });
    const fee = await estimateLiveFee({ kind: 'send', token: findToken('solana:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')!, to: ACCTS.solana, amount: 1n }, ACCTS);
    expect(fee.expected).toBe(5_000n + 2_039_280n);
    expect(fee.note).toMatch(/rent/);
  });

  it('asks the network for a swap transaction fee and shows the drain limit', async () => {
    const seen = stubRpc({ getFeeForMessage: () => ({ value: 85_000 }) });
    const tx = new Uint8Array(1 + 64 + 10);
    tx[0] = 1;
    const quote = { from: findToken('solana:native')!, tx: { kind: 'solana', base64: base64.encode(tx) } } as unknown as SwapQuote;
    const fee = await estimateLiveFee({ kind: 'swap', quote }, ACCTS);
    expect(seen).toContain('getFeeForMessage');
    expect(fee).toMatchObject({ expected: 85_000n, max: SOL_SWAP_OVERHEAD_LAMPORTS, limit: SOL_SWAP_OVERHEAD_LAMPORTS, overLimit: false });
  });
});

describe('Bitcoin fee estimates', () => {
  it('computes the coin-selection fee without a key', () => {
    const utxos = [{ txid: 'a'.repeat(64), vout: 0, value: 100_000 }];
    const fee = btcSelectionFee(ACCTS.bitcoin, utxos, [{ address: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', amount: 50_000n }], 10);
    expect(fee).toBeGreaterThan(1_000n);
    expect(fee).toBeLessThan(2_000n);
    expect(() => btcSelectionFee(ACCTS.bitcoin, utxos, [{ address: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', amount: 200_000n }], 10)).toThrow(/Insufficient/);
  });

  it('reads the fee a PSBT pays', () => {
    const script = btc.OutScript.encode(btc.Address(btc.NETWORK).decode(ACCTS.bitcoin));
    const tx = new btc.Transaction();
    tx.addInput({ txid: 'a'.repeat(64), index: 0, witnessUtxo: { script, amount: 100_000n } });
    tx.addOutputAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 60_000n, btc.NETWORK);
    tx.addOutput({ script, amount: 38_500n });
    expect(psbtFee(hex.encode(tx.toPSBT()))).toBe(1_500n);
  });
});
