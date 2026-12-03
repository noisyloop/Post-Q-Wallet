import { useEffect, useState } from 'react';
import { useWallet } from '../state';
import { Spinner } from './common';
import { usdOf } from './TokenPicker';
import { TOKENS } from '../../core/chains/registry';
import { fmtAmount, fmtUsd } from '../../core/format';
import type { FeeEstimate, FeeRequest } from '../../core/backend/types';

export type FeeState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; fee: FeeEstimate }
  | { status: 'error'; message: string };

/**
 * Estimate the network fee for `req`. Pass a stable `key` that changes only
 * when the request changes (e.g. the quote id), so re-renders don't refetch.
 */
export const useNetworkFee = (req: FeeRequest | null, key: string): FeeState => {
  const { backend, accounts } = useWallet();
  const [state, setState] = useState<FeeState>({ status: 'idle' });
  useEffect(() => {
    if (!req || !accounts) { setState({ status: 'idle' }); return; }
    let live = true;
    setState({ status: 'loading' });
    backend.estimateFee(req, accounts)
      .then((fee) => { if (live) setState({ status: 'ready', fee }); })
      .catch((e: Error) => { if (live) setState({ status: 'error', message: e.message }); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, backend, accounts]);
  return state;
};

/** USD with a floor, so a real but tiny fee never reads as "$0.00". */
const usdLabel = (usd: number) => (usd > 0 && usd < 0.01 ? '< $0.01' : fmtUsd(usd));

const native = (chainId: string) => TOKENS.find((t) => t.chainId === chainId && !t.address)!;

/** A `.kv` row: expected fee in native units and USD, worst case and the wallet's limit underneath. */
export const NetworkFeeRow = ({ state }: { state: FeeState }) => {
  const { prices } = useWallet();
  if (state.status === 'idle') return null;
  if (state.status === 'loading') {
    return <div className="fee" data-testid="network-fee"><span>Network fee</span><b className="muted"><Spinner size={14} /> Estimating…</b></div>;
  }
  if (state.status === 'error') {
    return (
      <div className="fee" data-testid="network-fee">
        <span>Network fee</span>
        <div className="fee-value"><b>Unavailable</b><small>Couldn't estimate. Signing still enforces the wallet's fee limit.</small></div>
      </div>
    );
  }
  const { fee } = state;
  const t = native(fee.chainId);
  const amt = (v: bigint) => `${fmtAmount(v, t.decimals, 8)} ${t.symbol}`;
  const details = [
    fee.max > fee.expected ? `Up to ${amt(fee.max)}` : null,
    fee.limit !== undefined ? `limit ${amt(fee.limit)}` : null,
  ].filter(Boolean).join(' · ');
  return (
    <div className="fee" data-testid="network-fee">
      <span>Network fee</span>
      <div className="fee-value">
        <b className={fee.overLimit ? 'fee-over' : undefined}>≈ {amt(fee.expected)} <span className="muted">({usdLabel(usdOf(t, fee.expected, prices))})</span></b>
        {details && <small>{details}</small>}
        {fee.txCount > 1 && <small>Covers {fee.txCount} transactions (token approval, then swap)</small>}
        {fee.note && <small>{fee.note}</small>}
        {fee.overLimit && <small className="fee-over">Above this wallet's fee limit, so signing would be refused. Try again when the network is calmer.</small>}
      </div>
    </div>
  );
};

/** True when the estimate shows signing would be refused. */
export const feeBlocks = (s: FeeState) => s.status === 'ready' && s.fee.overLimit;
