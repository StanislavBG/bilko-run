/**
 * JSON for a metadata blob, always valid and at most maxBytes chars. Over the cap it
 * keeps only flow/step (strings, 40 chars each) and marks the blob _truncated.
 */
export function safeMeta(val: unknown, maxBytes: number): string {
  let s: string | undefined;
  try { s = JSON.stringify(val ?? {}); } catch { s = undefined; }
  if (typeof s === 'string' && s.length <= maxBytes) return s;
  const out: { flow?: string; step?: string; _truncated: true } = { _truncated: true };
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const v = val as Record<string, unknown>;
    if (typeof v.flow === 'string') out.flow = v.flow.slice(0, 40);
    if (typeof v.step === 'string') out.step = v.step.slice(0, 40);
  }
  const t = JSON.stringify(out);
  return t.length <= maxBytes ? t : '{}';
}
