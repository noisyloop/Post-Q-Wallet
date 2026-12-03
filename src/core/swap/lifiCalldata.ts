/**
 * Decoding of the calldata a LI.FI quote asks us to send to the LI.FI Diamond.
 *
 * Only the parts every facet shares are decoded, so this works without the
 * ABI of each individual bridge:
 *
 *  - Bridge calls (`startBridgeTokensVia*` / `swapAndStartBridgeTokensVia*`)
 *    take `ILiFi.BridgeData` as their first argument. It names the receiver,
 *    the destination chain and the asset being bridged.
 *  - Same-chain swaps (`swapTokensGeneric`, `swapTokens{Single,Multiple}V3*`)
 *    start with `(bytes32 txId, string integrator, string referrer,
 *    address receiver, uint256 minAmountOut, ...)`.
 *
 * Non-EVM destinations use a placeholder receiver in BridgeData, and the real
 * one sits in the bridge-specific data that follows. For those (and for routes
 * with a destination call) the validator instead requires the destination
 * address to appear in the calldata.
 */
import { decodeAbiParameters, encodeAbiParameters, type Hex } from 'viem';
import { base58, hex } from '@scure/base';

/** Receiver LI.FI puts in BridgeData when the destination chain isn't EVM. */
export const NON_EVM_RECEIVER = '0x11f111f111f111F111f111f111F111f111f111F1';

const BRIDGE_DATA = {
  type: 'tuple',
  components: [
    { name: 'transactionId', type: 'bytes32' },
    { name: 'bridge', type: 'string' },
    { name: 'integrator', type: 'string' },
    { name: 'referrer', type: 'address' },
    { name: 'sendingAssetId', type: 'address' },
    { name: 'receiver', type: 'address' },
    { name: 'minAmount', type: 'uint256' },
    { name: 'destinationChainId', type: 'uint256' },
    { name: 'hasSourceSwaps', type: 'bool' },
    { name: 'hasDestinationCall', type: 'bool' },
  ],
} as const;

const SWAP_HEAD = [
  { name: 'transactionId', type: 'bytes32' },
  { name: 'integrator', type: 'string' },
  { name: 'referrer', type: 'string' },
  { name: 'receiver', type: 'address' },
  { name: 'minAmountOut', type: 'uint256' },
] as const;

export interface DecodedBridgeCall {
  kind: 'bridge';
  bridge: string;
  sendingAssetId: string;
  receiver: string;
  minAmount: bigint;
  destinationChainId: bigint;
  hasSourceSwaps: boolean;
  hasDestinationCall: boolean;
}

export interface DecodedSwapCall {
  kind: 'swap';
  receiver: string;
  minAmountOut: bigint;
}

export type DecodedLifiCall = DecodedBridgeCall | DecodedSwapCall;

const args = (data: string): Hex | null => (/^0x[0-9a-fA-F]*$/.test(data) && data.length >= 10 + 64 && (data.length - 10) % 64 === 0
  ? (`0x${data.slice(10)}` as Hex) : null);

/** Decode the shared head of a Diamond call. Returns null if the data doesn't fit the expected shape. */
export const decodeLifiCall = (data: string, crossChain: boolean): DecodedLifiCall | null => {
  const a = args(data);
  if (!a) return null;
  try {
    if (crossChain) {
      const [b] = decodeAbiParameters([BRIDGE_DATA], a);
      return {
        kind: 'bridge', bridge: b.bridge, sendingAssetId: b.sendingAssetId, receiver: b.receiver, minAmount: b.minAmount,
        destinationChainId: b.destinationChainId, hasSourceSwaps: b.hasSourceSwaps, hasDestinationCall: b.hasDestinationCall,
      };
    }
    const [, , , receiver, minAmountOut] = decodeAbiParameters(SWAP_HEAD, a);
    return { kind: 'swap', receiver, minAmountOut };
  } catch {
    return null;
  }
};

const lowerAscii = (b: Uint8Array): Uint8Array => b.map((x) => (x >= 0x41 && x <= 0x5a ? x + 0x20 : x));

/**
 * True if `bytes` contains `recipient`, either as its raw address bytes
 * (20-byte EVM address, 32-byte base58 key) or as text (case-insensitive).
 */
export const bytesNameRecipient = (bytes: Uint8Array, recipient: string): boolean => {
  const h = hex.encode(bytes);
  let raw: string | null = null;
  if (/^0x[0-9a-fA-F]{40}$/.test(recipient)) raw = recipient.slice(2).toLowerCase();
  else {
    try { raw = hex.encode(base58.decode(recipient)); } catch { raw = null; }
  }
  if (raw && raw.length >= 40 && h.includes(raw)) return true;
  const text = hex.encode(new TextEncoder().encode(recipient.toLowerCase()));
  return text.length >= 40 && hex.encode(lowerAscii(bytes)).includes(text);
};

// ---------- encoders (demo backend and tests) ----------

export const encodeLifiBridgeCall = (b: Omit<DecodedBridgeCall, 'kind'>, extra: Hex = '0x'): Hex => {
  const body = encodeAbiParameters([BRIDGE_DATA, { type: 'bytes' }], [{
    transactionId: `0x${'00'.repeat(32)}`, bridge: b.bridge, integrator: 'post-q-wallet', referrer: '0x0000000000000000000000000000000000000000',
    sendingAssetId: b.sendingAssetId as Hex, receiver: b.receiver as Hex, minAmount: b.minAmount, destinationChainId: b.destinationChainId,
    hasSourceSwaps: b.hasSourceSwaps, hasDestinationCall: b.hasDestinationCall,
  }, extra]);
  return `0x4630a0d8${body.slice(2)}`;
};

export const encodeLifiSwapCall = (receiver: string, minAmountOut: bigint): Hex => {
  const body = encodeAbiParameters([...SWAP_HEAD, { type: 'bytes' }],
    [`0x${'00'.repeat(32)}`, 'post-q-wallet', '', receiver as Hex, minAmountOut, '0x']);
  return `0x4666fc80${body.slice(2)}`;
};
