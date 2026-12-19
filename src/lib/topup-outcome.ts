export type FlowTracker = (flow: string, step: string, props?: Record<string, unknown>) => void;

/** Emit checkout success/cancel for a ?topup= return from Stripe, at most once per visit. */
export function emitTopupOutcome(
  search: string,
  store: Pick<Storage, 'getItem' | 'setItem'>,
  track: FlowTracker,
): void {
  const step = new URLSearchParams(search).get('topup');
  if (step !== 'success' && step !== 'cancel') return;
  const key = `bilko:topup-step:${step}`;
  try {
    if (store.getItem(key)) return;
    store.setItem(key, '1');
  } catch {
    // Storage unavailable: still emit once for this call.
  }
  track('checkout', step, { product: 'credits' });
}
