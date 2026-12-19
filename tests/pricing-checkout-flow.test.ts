// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { emitTopupOutcome } from '../src/lib/topup-outcome.js';

function memStore() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

describe('emitTopupOutcome', () => {
  it('emits one success', () => {
    const track = vi.fn();
    emitTopupOutcome('?topup=success', memStore(), track);
    expect(track.mock.calls).toEqual([['checkout', 'success', { product: 'credits' }]]);
  });
  it('emits one cancel', () => {
    const track = vi.fn();
    emitTopupOutcome('?topup=cancel', memStore(), track);
    expect(track.mock.calls).toEqual([['checkout', 'cancel', { product: 'credits' }]]);
  });
  it('emits nothing without the param', () => {
    const track = vi.fn();
    emitTopupOutcome('', memStore(), track);
    emitTopupOutcome('?topup=bogus', memStore(), track);
    expect(track).not.toHaveBeenCalled();
  });
  it('emits nothing on a second call with the same store', () => {
    const store = memStore();
    const track = vi.fn();
    emitTopupOutcome('?topup=success', store, track);
    track.mockClear();
    emitTopupOutcome('?topup=success', store, track);
    expect(track).not.toHaveBeenCalled();
  });
});
