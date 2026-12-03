/**
 * Network-fee estimates for review screens. Nothing here signs or sends.
 *
 * EVM estimates use the same RPC fee parameters `evmSendRaw` will use and the
 * same per-chain ceiling it enforces, so a fee shown as over the limit is one
 * signing would refuse anyway.
 */
import type { Address, Hex } from 'viem';
import * as btc from '@scure/btc-signer';
import { base64, hex } from '@scure/base';
import { getChain, type Token } from './chains/registry';
import { evmAllowance, evmApproveRequest, evmClient, evmTransferRequest, type EvmTxRequest } from './chains/evm';
import { associatedTokenAddress, decodeCompactU16, solRpc } from './chains/solana';
import { btcFeeRate, btcUtxos, opReturnScript, type BtcOutput } from './chains/bitcoin';
import type { Accounts } from './keyring';
import type { FeeEstimate, FeeRequest } from './backend/types';
import type { SwapQuote } from './swap/types';

/** SOL a Solana swap may spend beyond the swapped amount; enforced in `executeSwap`. */
export const SOL_SWAP_OVERHEAD_LAMPORTS = 50_000_000n;
/** Solana base fee per signature. */
export const SOL_SIGNATURE_FEE = 5_000n;
/** Used when a swap's gas can't be estimated before its approval lands. */
const FALLBACK_SWAP_GAS = 500_000n;
const TOKEN_ACCOUNT_SIZE = 165;

const min = (a: bigint, b: bigint) => (a < b ? a : b);

// ---------- EVM ----------

interface EvmLeg { req: EvmTxRequest; gas?: bigint; fallbackGas?: bigint }

export const evmFeeEstimate = async (chainId: string, from: string, legs: EvmLeg[], note?: string): Promise<FeeEstimate> => {
  const client = evmClient(chainId);
  const [fees, block] = await Promise.all([client.estimateFeesPerGas(), client.getBlock().catch(() => null)]);
  const maxPer = fees.maxFeePerGas ?? fees.gasPrice;
  if (maxPer === undefined) throw new Error('RPC returned no fee parameters');
  const base = block?.baseFeePerGas;
  const expectedPer = base != null && fees.maxPriorityFeePerGas != null ? min(base + fees.maxPriorityFeePerGas, maxPer) : maxPer;
  const limit = getChain(chainId).maxNetworkFee;
  let usedFallback = false;
  let expected = 0n;
  let max = 0n;
  let overLimit = false;
  for (const leg of legs) {
    let gas = leg.gas;
    if (gas === undefined) {
      try {
        gas = await client.estimateGas({ account: from as Address, to: leg.req.to, data: leg.req.data, value: leg.req.value });
      } catch (e) {
        if (leg.fallbackGas === undefined) throw e;
        gas = leg.fallbackGas;
        usedFallback = true;
      }
    }
    expected += gas * expectedPer;
    max += gas * maxPer;
    if (limit !== undefined && gas * maxPer > limit) overLimit = true;
  }
  return {
    chainId, expected, max, limit, overLimit, txCount: legs.length,
    note: usedFallback ? 'Swap gas is estimated until the approval confirms' : note,
  };
};

const evmSwapLegs = async (q: SwapQuote): Promise<EvmLeg[]> => {
  if (q.tx.kind !== 'evm') throw new Error('Not an EVM quote');
  const req = q.request;
  const legs: EvmLeg[] = [];
  let needsApproval = false;
  if (q.from.address && q.approvalAddress) {
    const allowance = await evmAllowance(q.from.chainId, q.from.address as Address, req.fromAddress as Address, q.approvalAddress as Address);
    needsApproval = allowance < req.fromAmount;
    if (needsApproval) legs.push({ req: evmApproveRequest(q.from.chainId, q.from.address as Address, q.approvalAddress as Address, req.fromAmount) });
  }
  legs.push({
    req: { chainId: q.from.chainId, to: q.tx.to as Address, data: q.tx.data as Hex, value: q.tx.value },
    gas: q.tx.gasLimit,
    fallbackGas: needsApproval ? FALLBACK_SWAP_GAS : undefined,
  });
  return legs;
};

// ---------- Solana ----------

/** Fee the network would charge for a serialized (legacy or v0) transaction, priority fees included. */
const solanaTxFee = async (txBytes: Uint8Array): Promise<bigint> => {
  const [numSigs, sigLen] = decodeCompactU16(txBytes, 0);
  const message = txBytes.slice(sigLen + numSigs * 64);
  try {
    const r = await solRpc<{ value: number | null }>('getFeeForMessage', [base64.encode(message), { commitment: 'confirmed' }]);
    if (r.value !== null) return BigInt(r.value);
  } catch { /* fall back to the base fee */ }
  return SOL_SIGNATURE_FEE * BigInt(Math.max(1, numSigs));
};

const solanaSendFee = async (token: Token, to: string): Promise<FeeEstimate> => {
  let expected = SOL_SIGNATURE_FEE;
  let note: string | undefined;
  if (token.address) {
    const ata = associatedTokenAddress(to, token.address);
    const info = await solRpc<{ value: unknown | null }>('getAccountInfo', [ata, { encoding: 'base64', commitment: 'confirmed' }]);
    if (info.value === null) {
      expected += BigInt(await solRpc<number>('getMinimumBalanceForRentExemption', [TOKEN_ACCOUNT_SIZE]));
      note = "Includes rent to create the recipient's token account";
    }
  }
  return { chainId: 'solana', expected, max: expected, overLimit: false, txCount: 1, note };
};

// ---------- Bitcoin ----------

/** Fee a PSBT pays: inputs minus outputs. */
export const psbtFee = (psbtHex: string): bigint => {
  const tx = btc.Transaction.fromPSBT(hex.decode(psbtHex), { allowUnknownOutputs: true });
  let fee = 0n;
  for (let i = 0; i < tx.inputsLength; i++) fee += tx.getInput(i).witnessUtxo?.amount ?? 0n;
  for (let i = 0; i < tx.outputsLength; i++) fee -= tx.getOutput(i).amount ?? 0n;
  return fee;
};

/** Fee coin selection would pick for these outputs, without needing a key. */
export const btcSelectionFee = (address: string, utxos: { txid: string; vout: number; value: number }[], outputs: BtcOutput[], feePerByte: number): bigint => {
  const script = btc.OutScript.encode(btc.Address(btc.NETWORK).decode(address));
  const inputs = utxos.map((u) => ({ txid: u.txid, index: u.vout, witnessUtxo: { script, amount: BigInt(u.value) } }));
  const sel = btc.selectUTXO(inputs, outputs as never, 'default', {
    changeAddress: address, feePerByte: BigInt(Math.ceil(feePerByte)), bip69: true, createTx: false, network: btc.NETWORK,
    allowUnknownOutputs: true,
  });
  if (!sel || sel.fee === undefined) throw new Error('Insufficient BTC to cover amount + network fee');
  return sel.fee;
};

const btcFee = async (address: string, outputs: BtcOutput[]): Promise<FeeEstimate> => {
  const [utxos, rate] = await Promise.all([btcUtxos(address), btcFeeRate()]);
  const fee = btcSelectionFee(address, utxos, outputs, rate);
  return { chainId: 'bitcoin', expected: fee, max: fee, overLimit: false, txCount: 1, note: `${Math.ceil(rate)} sat/vB` };
};

// ---------- entry point ----------

export const estimateLiveFee = async (r: FeeRequest, accounts: Accounts): Promise<FeeEstimate> => {
  if (r.kind === 'send') {
    const fam = getChain(r.token.chainId).family;
    if (fam === 'evm') return evmFeeEstimate(r.token.chainId, accounts.evm, [{ req: evmTransferRequest(r.token, r.to as Address, r.amount) }]);
    if (fam === 'solana') return solanaSendFee(r.token, r.to);
    return btcFee(accounts.bitcoin, [{ address: r.to, amount: r.amount }]);
  }
  const q = r.quote;
  if (q.tx.kind === 'evm') return evmFeeEstimate(q.from.chainId, accounts.evm, await evmSwapLegs(q));
  if (q.tx.kind === 'solana') {
    const expected = await solanaTxFee(base64.decode(q.tx.base64));
    return {
      chainId: 'solana', expected, max: SOL_SWAP_OVERHEAD_LAMPORTS, limit: SOL_SWAP_OVERHEAD_LAMPORTS,
      overLimit: expected > SOL_SWAP_OVERHEAD_LAMPORTS, txCount: 1, note: 'May include temporary account rent, refunded after the swap',
    };
  }
  if (q.tx.psbtHex) {
    const fee = psbtFee(q.tx.psbtHex);
    return { chainId: 'bitcoin', expected: fee, max: fee, limit: 100_000n, overLimit: fee > 100_000n, txCount: 1 };
  }
  const memo = q.tx.memo ?? '';
  const memoBytes = /^(0x)?[0-9a-f]+$/i.test(memo) && memo.length % 2 === 0 ? hex.decode(memo.replace(/^0x/, '')) : new TextEncoder().encode(memo);
  return btcFee(accounts.bitcoin, [
    { address: q.tx.to!, amount: q.tx.value! },
    ...(memoBytes.length ? [{ script: opReturnScript(memoBytes), amount: 0n }] : []),
  ]);
};
