import { readSessionIds, isValidId } from '../session-identity.js';

/** bilko_vid/bilko_sid Checkout Session metadata from the request's validated session cookies. */
export function checkoutIdMetadata(req: { headers: { cookie?: string }; bilkoIds?: { visitorId: string | null; sessionId: string | null } }): Record<string, string> {
  const ids = req.bilkoIds ?? readSessionIds(req.headers.cookie);
  const out: Record<string, string> = {};
  if (isValidId(ids.visitorId)) out.bilko_vid = ids.visitorId;
  if (isValidId(ids.sessionId)) out.bilko_sid = ids.sessionId;
  return out;
}
