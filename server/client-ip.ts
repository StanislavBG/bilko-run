import type { IncomingHttpHeaders } from 'node:http';

/**
 * The client IP that rate limits key on. The leftmost X-Forwarded-For entry is
 * caller-controlled, so it is never read. Render's Cloudflare edge overwrites
 * cf-connecting-ip; use it only when it is one non-empty value (not 'unknown'),
 * else fall back to req.ip, else ''.
 */
export function clientIp(req: { ip?: string; headers: IncomingHttpHeaders }): string {
  const cf = req.headers['cf-connecting-ip'];
  const cfIp = typeof cf === 'string' ? cf.trim() : '';
  // Node joins a repeated header with ', ', so a comma means more than one value.
  const single = cfIp !== '' && !cfIp.includes(',') && cfIp.toLowerCase() !== 'unknown';
  return single ? cfIp : (req.ip ?? '');
}
