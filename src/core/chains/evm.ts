import {
  createPublicClient, createWalletClient, encodeFunctionData, erc20Abi, http, bytesToHex,
  type Address, type Hex, type PublicClient, type Chain as ViemChain,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getChain, TOKENS, type Token } from './registry';

const clients = new Map<string, PublicClient>();

const viemChain = (id: string): ViemChain => {
  const c = getChain(id);
  return {
    id: c.evmChainId!,
    name: c.name,
    nativeCurrency: { name: c.nativeSymbol, symbol: c.nativeSymbol, decimals: c.nativeDecimals },
    rpcUrls: { default: { http: [c.rpcUrl] } },
  };
};

export const evmClient = (chainId: string): PublicClient => {
  let c = clients.get(chainId);
  if (!c) {
    c = createPublicClient({ chain: viemChain(chainId), transport: http(getChain(chainId).rpcUrl, { timeout: 15_000 }) }) as PublicClient;
    clients.set(chainId, c);
  }
  return c;
};

export const evmBalances = async (chainId: string, owner: Address): Promise<Map<Token, bigint>> => {
  const client = evmClient(chainId);
  const out = new Map<Token, bigint>();
  await Promise.all(TOKENS.filter((t) => t.chainId === chainId).map(async (t) => {
    const bal = t.address
      ? await client.readContract({ address: t.address as Address, abi: erc20Abi, functionName: 'balanceOf', args: [owner] })
      : await client.getBalance({ address: owner });
    out.set(t, bal);
  }));
  return out;
};

export interface EvmTxRequest {
  chainId: string;
  to: Address;
  data?: Hex;
  value?: bigint;
  gas?: bigint;
}

/** Refuse fee parameters whose worst case exceeds the chain's fee ceiling. */
export const checkNetworkFee = (chainId: string, gas: bigint, maxFeePerGas: bigint): void => {
  const cap = getChain(chainId).maxNetworkFee;
  if (cap === undefined) throw new Error(`No fee ceiling configured for ${chainId}`);
  if (gas <= 0n || maxFeePerGas <= 0n) throw new Error('Invalid network fee parameters');
  if (gas * maxFeePerGas > cap) {
    throw new Error(`Network fee could reach ${Number(gas * maxFeePerGas) / 1e18} ${getChain(chainId).nativeSymbol}, above this wallet's limit — try again later`);
  }
};

/**
 * Signs locally with a short-lived key and broadcasts the raw transaction.
 * Fee parameters are filled in from the RPC, then capped before signing.
 */
export const evmSendRaw = async (priv: Uint8Array, req: EvmTxRequest): Promise<Hex> => {
  const account = privateKeyToAccount(bytesToHex(priv));
  const chain = viemChain(req.chainId);
  const wallet = createWalletClient({ account, chain, transport: http(getChain(req.chainId).rpcUrl, { timeout: 15_000 }) });
  const prepared = await wallet.prepareTransactionRequest({ to: req.to, data: req.data, value: req.value ?? 0n, gas: req.gas, chain });
  const perGas = prepared.maxFeePerGas ?? prepared.gasPrice;
  if (prepared.gas === undefined || perGas === undefined) throw new Error('RPC returned no fee parameters');
  if (prepared.chainId !== chain.id || prepared.to?.toLowerCase() !== req.to.toLowerCase() ||
    (prepared.value ?? 0n) !== (req.value ?? 0n) || (prepared.data ?? '0x') !== (req.data ?? '0x')) throw new Error('Prepared transaction does not match the request');
  checkNetworkFee(req.chainId, prepared.gas, perGas);
  const signed = await wallet.signTransaction(prepared as Parameters<typeof wallet.signTransaction>[0]);
  return wallet.sendRawTransaction({ serializedTransaction: signed });
};

export const evmTransferRequest = (token: Token, to: Address, amount: bigint): EvmTxRequest =>
  token.address
    ? { chainId: token.chainId, to: token.address as Address, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] }) }
    : { chainId: token.chainId, to, value: amount };

export const evmAllowance = (chainId: string, token: Address, owner: Address, spender: Address) =>
  evmClient(chainId).readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [owner, spender] });

/** Exact-amount approval — the wallet never grants unlimited allowances. */
export const evmApproveRequest = (chainId: string, token: Address, spender: Address, amount: bigint): EvmTxRequest => ({
  chainId,
  to: token,
  data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] }),
});

export const evmWaitForReceipt = (chainId: string, hash: Hex) =>
  evmClient(chainId).waitForTransactionReceipt({ hash, timeout: 180_000 });
