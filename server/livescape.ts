/**
 * Livescape (animated website backgrounds) runs inside this server. Its engine is
 * @bilkobibitkov/livescape; this file only connects it. It owns /projects/livescape/api/*.
 *
 * Register before CORS: customers' websites load its scripts cross-origin, and it sets
 * its own CORS, CSP and cache headers.
 */
import type { FastifyInstance } from 'fastify';
import { tagAppBackend } from './app-backends/http.js';
import { clientIp } from './client-ip.js';
import { verifyClerkToken } from './clerk.js';
import { getClient } from './db.js';

const SLUG = 'livescape';
const MAX_RETRY_MS = 5 * 60_000;

export async function registerLivescape(app: FastifyInstance, opts: { retryMs?: number } = {}): Promise<void> {
  // One app must never stop bilko.run from starting, so a failed load is logged, not thrown.
  try {
    const { createLivescape } = await import('@bilkobibitkov/livescape');
    const livescape = createLivescape({
      origin: 'https://bilko.run',
      path: `/projects/${SLUG}`,
      database: getClient(),
      geminiKey: process.env.LIVESCAPE_GEMINI_API_KEY,
      verifyEmail: verifyClerkToken,
    });
    app.addHook('onRequest', async (req, reply) => {
      if (!livescape.owns(req.url)) return;
      // The onResponse hooks still run, after the engine has rewritten req.url: tag it for them.
      tagAppBackend(req, SLUG);
      // The engine rate-limits on the last X-Forwarded-For entry, which here is a proxy.
      req.raw.headers['x-forwarded-for'] = clientIp(req);
      reply.hijack();
      livescape.handle(req.raw, reply.raw);
    });

    // A failed start leaves its tables and worker missing, so try again until it works.
    let closing = false;
    let retry: NodeJS.Timeout | undefined;
    const start = async (delayMs: number): Promise<void> => {
      try {
        await livescape.start();
        // The server closed while the database was still answering: stop the worker that just started.
        if (closing) await livescape.stop();
      } catch (err) {
        app.log.error({ err }, 'livescape: failed to start');
        if (closing) return;
        retry = setTimeout(() => void start(Math.min(delayMs * 2, MAX_RETRY_MS)), delayMs);
        retry.unref();
      }
    };
    // Not awaited: a slow database would hit Fastify's 10 s hook limit and fail the boot.
    app.addHook('onReady', async () => { void start(opts.retryMs ?? 5_000); });
    app.addHook('onClose', async () => {
      closing = true;
      clearTimeout(retry);
      await livescape.stop().catch((err: unknown) => app.log.error({ err }, 'livescape: failed to stop'));
    });
  } catch (err) {
    app.log.error({ err }, 'livescape: failed to load');
  }
}
