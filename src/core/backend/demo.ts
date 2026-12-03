/**
 * Demo backend: deterministic balances, prices and quotes so the wallet can
 * be explored (and screenshotted) without network access or real funds.
 * Key generation, vault encryption and quote safety checks still run for
 * real; only network I/O is simulated and nothing is ever broadcast.
 */
import { bytesToHex } from 'viem';
import { sha256 } from '@noble/hashes/sha256';
import { base58 } from '@scure/base';
import { getChain, lifiTokenAddress, TOKENS, tokenKey, type Token } from '../chains/registry';
import { LIFI_DIAMOND } from '../swap/validate';
import { SOL_SWAP_OVERHEAD_LAMPORTS } from '../fees';
import { encodeLifiBridgeCall, encodeLifiSwapCall, NON_EVM_RECEIVER } from '../swap/lifiCalldata';
import type { QuoteRequest, SwapProgress, SwapQuote, SwapTx } from '../swap/types';
import type { Backend, Holding, Prices } from './types';
import { poolAddressFor } from '../launch/plan';
import { configToJson } from '../launch/record';

const PRICES: Prices = {
  ethereum: { usd: 3842.17, change24h: 2.41 },
  'usd-coin': { usd: 1.0, change24h: 0.01 },
  tether: { usd: 1.0, change24h: -0.02 },
  'polygon-ecosystem-token': { usd: 0.412, change24h: -1.37 },
  binancecoin: { usd: 712.35, change24h: 0.88 },
  'avalanche-2': { usd: 38.9, change24h: 3.12 },
  solana: { usd: 214.62, change24h: 5.27 },
  bitcoin: { usd: 108_420.5, change24h: 1.06 },
};

const START: Record<string, number> = {
  'ethereum:native': 1.284,
  'ethereum:0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48': 2450.0,
  'base:native': 0.412,
  'base:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913': 812.55,
  'arbitrum:native': 0.735,
  'polygon:native': 640.2,
  'solana:native': 18.42,
  'solana:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v': 325.1,
  'bitcoin:native': 0.0521,
  'bsc:native': 0.9,
  'avalanche:native': 12.5,
};

const units = (t: Token, n: number): bigint => BigInt(Math.round(n * 10 ** Math.min(t.decimals, 9))) * 10n ** BigInt(Math.max(0, t.decimals - 9));
const asNumber = (t: Token, v: bigint): number => Number(v) / 10 ** t.decimals;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const fakeHash = (seed: string, family: string): string => {
  const h = sha256(new TextEncoder().encode(seed + Date.now()));
  if (family === 'solana') return base58.encode(new Uint8Array([...h, ...sha256(h)]));
  if (family === 'bitcoin') return bytesToHex(h).slice(2);
  return bytesToHex(h);
};

const ROUTES: Record<string, { name: string; route: string[]; secs: number }> = {
  'evm>evm': { name: 'Across', route: ['Across'], secs: 18 },
  'evm>solana': { name: 'Mayan', route: ['Uniswap', 'Mayan Swift'], secs: 42 },
  'solana>evm': { name: 'Mayan', route: ['Jupiter', 'Mayan Swift'], secs: 45 },
  'evm>bitcoin': { name: 'THORChain', route: ['THORChain'], secs: 600 },
  'bitcoin>evm': { name: 'THORChain', route: ['THORChain'], secs: 900 },
  'bitcoin>solana': { name: 'THORChain', route: ['THORChain', 'Jupiter'], secs: 960 },
  'solana>bitcoin': { name: 'THORChain', route: ['Jupiter', 'THORChain'], secs: 700 },
  'solana>solana': { name: 'Jupiter', route: ['Jupiter'], secs: 4 },
};

export const createDemoBackend = (): Backend => {
  const holdings = new Map<string, number>(Object.entries(START));

  return {
    kind: 'demo',

    async balances() {
      await sleep(250);
      return TOKENS.filter((t) => holdings.has(tokenKey(t))).map<Holding>((t) => ({ token: t, amount: units(t, holdings.get(tokenKey(t))!) }));
    },

    async prices() {
      return PRICES;
    },

    async quote(req: QuoteRequest) {
      await sleep(700);
      const fromC = getChain(req.from.chainId);
      const toC = getChain(req.to.chainId);
      const key = `${fromC.family}>${toC.family}`;
      const r = fromC.id === toC.id && fromC.family === 'evm'
        ? { name: 'Uniswap', route: ['Uniswap V3'], secs: 12 }
        : ROUTES[key] ?? ROUTES['evm>evm'];
      const fromUsd = asNumber(req.from, req.fromAmount) * PRICES[req.from.priceId].usd;
      const feeUsd = fromC.id === toC.id ? fromUsd * 0.0025 : Math.max(0.35, fromUsd * 0.0018);
      const gasUsd = fromC.family === 'evm' ? (fromC.id === 'ethereum' ? 3.85 : 0.04) : fromC.family === 'solana' ? 0.002 : 2.1;
      const toUsd = fromUsd - feeUsd;
      const toAmount = units(req.to, toUsd / PRICES[req.to.priceId].usd);
      const toAmountMin = (toAmount * BigInt(Math.round((1 - req.slippage) * 1e6))) / 1_000_000n;
      let tx: SwapTx;
      if (fromC.family === 'evm') {
        // Calldata shaped like the real Diamond call, so it goes through the same decoder checks.
        const data = fromC.id === toC.id
          ? encodeLifiSwapCall(req.toAddress, toAmountMin)
          : encodeLifiBridgeCall({
            bridge: r.name.toLowerCase(), sendingAssetId: lifiTokenAddress(req.from),
            receiver: toC.family === 'evm' ? req.toAddress : NON_EVM_RECEIVER,
            minAmount: req.fromAmount, destinationChainId: BigInt(toC.lifiId), hasSourceSwaps: false, hasDestinationCall: false,
          }, toC.family === 'solana' ? bytesToHex(base58.decode(req.toAddress)) : toC.family === 'bitcoin' ? bytesToHex(new TextEncoder().encode(req.toAddress)) : '0x');
        tx = { kind: 'evm', chainId: fromC.evmChainId!, to: LIFI_DIAMOND, data, value: req.from.address ? 0n : req.fromAmount };
      } else if (fromC.family === 'solana') {
        tx = { kind: 'solana', base64: 'AQ==' };
      } else {
        tx = { kind: 'bitcoin', to: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', value: req.fromAmount, memo: `=:DEMO:${req.toAddress}` };
      }
      return {
        id: `demo-${Date.now()}`,
        from: req.from, to: req.to,
        fromAmount: req.fromAmount, toAmount, toAmountMin,
        fromAddress: req.fromAddress, toAddress: req.toAddress,
        toolName: r.name, route: r.route, durationSec: r.secs,
        feeUsd, gasUsd, fromUsd, toUsd, slippage: req.slippage,
        approvalAddress: req.from.address && fromC.family === 'evm' ? LIFI_DIAMOND : undefined,
        tx,
        echo: {
          fromChainId: fromC.lifiId, toChainId: toC.lifiId,
          fromToken: lifiTokenAddress(req.from), toToken: lifiTokenAddress(req.to),
          fromAmount: req.fromAmount.toString(), fromAddress: req.fromAddress, toAddress: req.toAddress,
        },
        fetchedAt: Date.now(),
        request: { ...req },
      } satisfies SwapQuote;
    },

    async executeSwap(q, _signer, onProgress) {
      const fromC = getChain(q.from.chainId);
      const toC = getChain(q.to.chainId);
      if (q.from.address && fromC.family === 'evm') {
        onProgress({ phase: 'approving', message: `Approving exactly ${asNumber(q.from, q.fromAmount)} ${q.from.symbol}` });
        await sleep(900);
      }
      onProgress({ phase: 'signing', message: 'Signing transaction' });
      await sleep(700);
      const srcHash = fakeHash(q.id, fromC.family);
      onProgress({ phase: 'submitted', message: `Confirming on ${fromC.name}`, srcHash });
      await sleep(1100);
      const fk = tokenKey(q.from);
      const tk = tokenKey(q.to);
      holdings.set(fk, Math.max(0, (holdings.get(fk) ?? 0) - asNumber(q.from, q.fromAmount)));
      if (fromC.id !== toC.id) {
        onProgress({ phase: 'bridging', message: `Bridging to ${toC.name} via ${q.toolName}`, srcHash });
        await sleep(2200);
      }
      holdings.set(tk, (holdings.get(tk) ?? 0) + asNumber(q.to, q.toAmount));
      const done: SwapProgress = { phase: 'done', message: fromC.id === toC.id ? 'Swap complete' : 'Bridge complete', srcHash, dstHash: fromC.id !== toC.id ? fakeHash(srcHash, toC.family) : undefined };
      return done;
    },

    async send(token, _to, amount) {
      await sleep(1200);
      const k = tokenKey(token);
      holdings.set(k, Math.max(0, (holdings.get(k) ?? 0) - asNumber(token, amount)));
      return fakeHash(k, getChain(token.chainId).family);
    },

    // Fixed, plausible fees so the review screens can be explored offline.
    async estimateFee(r) {
      await sleep(250);
      const chainId = r.kind === 'send' ? r.token.chainId : r.quote.from.chainId;
      const c = getChain(chainId);
      if (c.family === 'solana') {
        const expected = r.kind === 'swap' ? 85_000n : 5_000n;
        return { chainId, expected, max: r.kind === 'swap' ? SOL_SWAP_OVERHEAD_LAMPORTS : expected, limit: r.kind === 'swap' ? SOL_SWAP_OVERHEAD_LAMPORTS : undefined, overLimit: false, txCount: 1 };
      }
      if (c.family === 'bitcoin') return { chainId, expected: 2_820n, max: 2_820n, overLimit: false, txCount: 1, note: '12 sat/vB' };
      const approval = r.kind === 'swap' && !!r.quote.approvalAddress;
      const gas = r.kind === 'swap' ? 260_000n + (approval ? 46_000n : 0n) : r.token.address ? 52_000n : 21_000n;
      const perGas = c.id === 'ethereum' ? 4_000_000_000n : c.id === 'polygon' ? 40_000_000_000n : c.id === 'bsc' ? 1_000_000_000n : c.id === 'avalanche' ? 2_000_000_000n : 20_000_000n;
      return { chainId, expected: gas * perGas, max: (gas * perGas * 3n) / 2n, limit: c.maxNetworkFee, overLimit: false, txCount: approval ? 2 : 1 };
    },

    async launchToken(plan, _signer, onProgress, onRecord, resume) {
      if (plan.errors.length) throw new Error(plan.errors[0]);
      let record = resume;
      if (!record || record.status !== 'token-created') {
        onProgress({ phase: 'token', message: 'Creating token, minting supply, revoking mint authority' });
        await sleep(1600);
        const mint = base58.encode(sha256(new TextEncoder().encode(`mint${Date.now()}`)));
        record = {
          id: mint, name: plan.config.name.trim(), symbol: plan.config.symbol.trim(), mint, status: 'token-created',
          createdAt: Date.now(), opensAt: plan.config.openAt, tokenTx: fakeHash(mint, 'solana'), config: configToJson(plan.config),
        };
        onRecord(record);
      }
      onProgress({ phase: 'pool', message: 'Creating pool with sniper tax and locking liquidity' });
      await sleep(2000);
      const sol = 'solana:native';
      holdings.set(sol, Math.max(0, (holdings.get(sol) ?? 0) - Number(plan.poolB) / 1e9 - 0.05));
      record = { ...record, status: 'live', pool: poolAddressFor(record.mint), poolTx: fakeHash(record.mint + 'pool', 'solana') };
      onRecord(record);
      onProgress({ phase: 'done', message: 'Launched' });
      return record;
    },
  };
};
