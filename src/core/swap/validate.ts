/**
 * Defensive checks applied to every swap quote before it can be signed.
 *
 * A compromised or buggy aggregator API is treated as untrusted input: the
 * transaction it returns must match what the user asked for, must target a
 * known contract, and must deliver funds to the user's own address.
 */
import { getAddress } from 'viem';
import { hex } from '@scure/base';
import { getChain, lifiTokenAddress } from '../chains/registry';
import { validateAddress } from '../security';
import { bytesNameRecipient, decodeLifiCall, NON_EVM_RECEIVER } from './lifiCalldata';
import type { QuoteRequest, SwapQuote } from './types';

/** LI.FI Diamond — identical deployment address on all supported EVM chains. */
export const LIFI_DIAMOND = '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE';
export const TRUSTED_EVM_TARGETS = new Set([LIFI_DIAMOND.toLowerCase()]);

export const QUOTE_TTL_MS = 60_000;

export interface SafetyCheck {
  label: string;
  ok: boolean;
  /** "block" = cannot proceed; "warn" = needs explicit acknowledgement. */
  level: 'ok' | 'warn' | 'block';
  detail?: string;
}

const sameAddr = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Share of the native amount above which an extra bridge fee is refused outright. */
const MAX_NATIVE_FEE_SHARE = 0.10;

/**
 * Bitcoin deposits to bridges such as THORChain or Chainflip carry the
 * destination in an OP_RETURN memo, so a tampered memo would redirect the
 * output. The memo must name the user's destination address, either as text
 * or as the address's raw bytes in a hex-encoded memo.
 */
export const memoNamesRecipient = (memo: string, recipient: string): boolean => {
  const m = memo.trim().toLowerCase();
  if (m.includes(recipient.toLowerCase())) return true;
  const hexMemo = m.replace(/^0x/, '');
  if (!/^[0-9a-f]+$/.test(hexMemo) || hexMemo.length % 2) return false;
  return bytesNameRecipient(hex.decode(hexMemo), recipient);
};

/** Highest gas limit accepted from a quote; LI.FI bridge calls use well under 1M. */
export const MAX_SWAP_GAS = 3_000_000n;

export const validateQuote = (q: SwapQuote, req: QuoteRequest, now = Date.now()): SafetyCheck[] => {
  const checks: SafetyCheck[] = [];
  const add = (label: string, ok: boolean, failLevel: 'warn' | 'block', detail?: string) =>
    checks.push({ label, ok, level: ok ? 'ok' : failLevel, detail });

  const fromChain = getChain(req.from.chainId);
  const toChain = getChain(req.to.chainId);

  add('Route matches your request',
    q.echo.fromChainId === fromChain.lifiId && q.echo.toChainId === toChain.lifiId &&
    sameAddr(q.echo.fromToken, lifiTokenAddress(req.from)) && sameAddr(q.echo.toToken, lifiTokenAddress(req.to)) &&
    q.echo.fromAmount === req.fromAmount.toString(),
    'block', 'The aggregator returned a different chain, token or amount than requested');

  add('Funds are delivered to your wallet',
    sameAddr(q.echo.toAddress, req.toAddress) && sameAddr(q.echo.fromAddress, req.fromAddress),
    'block', 'Recipient address in the quote does not match this wallet');

  const minExpected = (q.toAmount * BigInt(Math.round((1 - req.slippage - 0.001) * 1e6))) / 1_000_000n;
  add('Minimum received within slippage', q.toAmountMin >= minExpected && q.toAmountMin <= q.toAmount,
    'block', 'Guaranteed minimum is lower than your slippage tolerance allows');

  add('Quote is fresh', now - q.fetchedAt < QUOTE_TTL_MS, 'block', 'Quote expired — refresh to get a new price');

  if (q.tx.kind === 'evm') {
    add('Contract is the verified LI.FI router', TRUSTED_EVM_TARGETS.has(q.tx.to.toLowerCase()),
      'block', `Unknown contract ${q.tx.to}`);
    add('Correct network', q.tx.chainId === fromChain.evmChainId, 'block', 'Transaction targets a different chain id');
    if (req.from.address) {
      add('Exact-amount approval only',
        !q.approvalAddress || TRUSTED_EVM_TARGETS.has(q.approvalAddress.toLowerCase()),
        'block', `Approval requested for unknown spender ${q.approvalAddress}`);
    }
    const extra = q.tx.value - (req.from.address ? 0n : req.fromAmount);
    add('Native value matches amount', extra >= 0n, 'block', 'Transaction sends less than the quoted amount');
    if (extra > 0n) {
      const detail = `Sends an extra ${Number(extra) / 1e18} ${fromChain.nativeSymbol} as bridge fee`;
      if (req.from.address) {
        // Token swap that also attaches native coin: always show it and ask for acknowledgement.
        add('Bridge messaging fee', false, 'warn', detail);
      } else {
        const pct = Number(extra) / Number(req.fromAmount);
        add('Bridge messaging fee', pct < 0.03, pct < MAX_NATIVE_FEE_SHARE ? 'warn' : 'block', detail);
      }
    }
    try { getAddress(q.tx.to); } catch { add('Valid target address', false, 'block'); }
    if (q.tx.gasLimit !== undefined) {
      add('Gas limit is reasonable', q.tx.gasLimit > 0n && q.tx.gasLimit <= MAX_SWAP_GAS, 'block', `Quote asks for ${q.tx.gasLimit} gas`);
    }

    // Decode the Diamond call itself, so the recipient comes from what will actually execute.
    const crossChain = fromChain.id !== toChain.id;
    const call = decodeLifiCall(q.tx.data, crossChain);
    add('Swap instructions decoded', call !== null, 'block', 'The transaction data does not match a known LI.FI call');
    const data = /^0x([0-9a-fA-F]{2})*$/.test(q.tx.data) ? hex.decode(q.tx.data.slice(2)) : new Uint8Array();
    if (call?.kind === 'swap') {
      add('Swap pays your wallet', sameAddr(call.receiver, req.toAddress), 'block', `Swap output goes to ${call.receiver}`);
      add('On-chain minimum matches quote', call.minAmountOut >= minExpected, 'block', 'The transaction accepts less output than the quote promises');
    } else if (call?.kind === 'bridge') {
      add('Bridge targets the right chain', call.destinationChainId === BigInt(toChain.lifiId), 'block',
        `Bridge sends to chain ${call.destinationChainId}`);
      if (!call.hasSourceSwaps) {
        add('Bridge sends the right asset', sameAddr(call.sendingAssetId, lifiTokenAddress(req.from)), 'block', 'Bridge sends a different token');
      }
      if (toChain.family === 'evm' && !call.hasDestinationCall) {
        add('Bridge pays your wallet', sameAddr(call.receiver, req.toAddress), 'block', `Bridge delivers to ${call.receiver}`);
      } else if (toChain.family !== 'evm') {
        add('Bridge pays your wallet', sameAddr(call.receiver, NON_EVM_RECEIVER) && bytesNameRecipient(data, req.toAddress), 'block',
          'The bridge instructions do not name your destination address');
      } else {
        // Destination call (e.g. a swap after bridging): the final recipient is inside data we can't fully decode.
        const named = sameAddr(call.receiver, req.toAddress) || bytesNameRecipient(data, req.toAddress);
        add('Bridge pays your wallet', named, 'block', 'The bridge instructions do not name your destination address');
        if (named && !sameAddr(call.receiver, req.toAddress)) {
          add('Destination swap verified', false, 'warn', 'Funds pass through a contract on the destination chain before reaching you');
        }
      }
    }
  } else if (q.tx.kind === 'solana') {
    add('Transaction payload present', q.tx.base64.length > 0, 'block');
  } else {
    add('Bitcoin payload present', !!(q.tx.psbtHex || (q.tx.to && q.tx.value)), 'block');
    if (!q.tx.psbtHex) {
      if (q.tx.value !== undefined) add('BTC amount matches', q.tx.value === req.fromAmount, 'block');
      if (q.tx.to) add('Valid Bitcoin deposit address', validateAddress('bitcoin', q.tx.to).ok, 'block', 'Deposit address is not a valid mainnet address');
      if (q.tx.memo) {
        add('Bridge memo pays your wallet', memoNamesRecipient(q.tx.memo, req.toAddress), 'block',
          'The bridge instruction does not name your destination address');
      }
    }
  }

  if (q.fromUsd > 0 && q.toUsd > 0) {
    const impact = 1 - q.toUsd / q.fromUsd;
    add('Price impact acceptable', impact < 0.05, impact < 0.15 ? 'warn' : 'block',
      `You lose ${(impact * 100).toFixed(1)}% of value to fees and price impact`);
  }
  return checks;
};

export const hasBlocker = (c: SafetyCheck[]) => c.some((x) => x.level === 'block');
export const hasWarning = (c: SafetyCheck[]) => c.some((x) => x.level === 'warn');
