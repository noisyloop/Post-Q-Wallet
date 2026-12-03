import type { Accounts } from '../keyring';
import type { Token } from '../chains/registry';
import type { QuoteRequest, SwapProgress, SwapQuote } from '../swap/types';
import type { LaunchPlan } from '../launch/plan';

export interface Signer {
  accounts: Accounts;
  withKey<T>(family: 'evm' | 'solana' | 'bitcoin', fn: (priv: Uint8Array) => Promise<T> | T): Promise<T>;
}

export interface Holding { token: Token; amount: bigint }

export type Prices = Record<string, { usd: number; change24h: number }>;

/** What a fee estimate is for. */
export type FeeRequest =
  | { kind: 'swap'; quote: SwapQuote }
  | { kind: 'send'; token: Token; to: string; amount: bigint };

/** Network fee for an action, in the source chain's native asset (smallest unit). */
export interface FeeEstimate {
  /** Registry chain id the fee is paid on. */
  chainId: string;
  /** Most likely total fee. */
  expected: bigint;
  /** Worst case the transaction(s) allow (gas limit x max fee per gas); equals `expected` where fees are fixed. */
  max: bigint;
  /** The wallet's ceiling for one transaction, if it enforces one on this chain. */
  limit?: bigint;
  /** True if any single transaction's worst case exceeds `limit`; signing would be refused. */
  overLimit: boolean;
  /** Number of transactions covered (e.g. 2 with a token approval). */
  txCount: number;
  /** Extra context, e.g. "includes creating the recipient's token account". */
  note?: string;
}

export interface Backend {
  kind: 'live' | 'demo';
  balances(accounts: Accounts): Promise<Holding[]>;
  prices(): Promise<Prices>;
  quote(req: QuoteRequest, signal?: AbortSignal): Promise<SwapQuote>;
  executeSwap(q: SwapQuote, signer: Signer, onProgress: (p: SwapProgress) => void): Promise<SwapProgress>;
  send(token: Token, to: string, amount: bigint, signer: Signer): Promise<string>;
  /** Estimate the network fee shown on review screens. Never signs anything. */
  estimateFee(req: FeeRequest, accounts: Accounts): Promise<FeeEstimate>;
  /**
   * Launch a token + locked, sniper-taxed pool. `onRecord` is called whenever
   * on-chain state changes so a partially completed launch can be resumed.
   */
  launchToken(plan: LaunchPlan, signer: Signer, onProgress: (p: LaunchProgress) => void, onRecord: (r: LaunchRecord) => void, resume?: LaunchRecord): Promise<LaunchRecord>;
}

export type LaunchPhase = 'token' | 'pool' | 'done';

export interface LaunchProgress { phase: LaunchPhase; message: string }

export interface LaunchRecord {
  id: string;
  name: string;
  symbol: string;
  mint: string;
  pool?: string;
  status: 'token-created' | 'live';
  createdAt: number;
  opensAt: number | null;
  tokenTx?: string;
  poolTx?: string;
  /** JSON-safe copy of the config, for resuming. */
  config: Record<string, unknown>;
}
