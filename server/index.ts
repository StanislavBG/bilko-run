import Fastify from 'fastify';
import cors from '@fastify/cors';
import compress from '@fastify/compress';
import staticPlugin from '@fastify/static';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, readFileSync } from 'fs';
import { initDb, dbAll } from './db.js';
import { initRegistry } from './registry-runtime.js';
import { registerToolRoutes } from './routes/tools/index.js';
import { registerStripeRoutes } from './routes/stripe.js';
import { registerWebProductRoutes } from './routes/web-products.js';
import { registerServiceBookingRoutes } from './routes/service-bookings.js';
import { registerFreeHourRoutes } from './routes/free-hour.js';
import { registerAgentBuyRoutes } from './routes/agent-buy.js';
import { registerAgentStorefrontRoutes } from './routes/agent-storefront.js';
import { registerSitemapRoutes } from './routes/sitemap.js';
import { registerAgentKeyRoutes } from './routes/agent-keys.js';
import { registerWalletRoutes } from './routes/wallet.js';
import { registerPlayCurrencyRoutes } from './routes/play-currency.js';
import { registerMenuOrderRoutes } from './routes/menu-orders.js';
import { registerAdminWebProductRoutes } from './routes/admin-web-products.js';
import { registerAdminBookingRoutes } from './routes/admin-bookings.js';
import { registerAnalyticsRoutes } from './routes/analytics.js';
import { registerBlogRoutes } from './routes/blog.js';
import { registerTelemetryRoutes } from './routes/telemetry.js';
import { registerSyntheticRoutes } from './routes/synthetic.js';
import { registerObservabilityRoutes } from './routes/admin-observability.js';
import { registerAdminApiKeyRoutes } from './routes/admin-api-keys.js';
import { registerAdminRegistryRoutes } from './routes/admin-registry.js';
import { registerAdminSessionRoutes } from './routes/admin-sessions.js';
import { registerAdminFunnelRoutes } from './routes/admin-funnel.js';
import { registerSessionManagerUsageRoutes } from './routes/admin-session-manager-usage.js';
import { registerSecretsRoutes } from './routes/admin-secrets.js';
import { registerAdminInternalDeviceRoutes } from './routes/admin-internal-device.js';
import { registerAdminGitViewerRoutes } from './routes/admin-git-viewer.js';
import { registerGameRoutes } from './routes/games.js';
import { registerBilkoDbRoutes } from './routes/bilko-db.js';
import { registerBilkoDbTeamRoutes } from './routes/bilko-db-team.js';
import { registerAcademyRoutes } from './routes/academy.js';
import { registerProjectDataRoutes } from './routes/project-data.js';
import { registerProjectEventsRoutes } from './routes/project-events.js';
import { registerProjectFeedbackRoutes } from './routes/project-feedback.js';
import { registerSmRelayRoutes } from './routes/sm-relay.js';
import { registerSmRelayBoxRoutes } from './routes/sm-relay-boxes.js';
import { registerSmRelayBoxIngestRoutes } from './routes/sm-relay-box-ingest.js';
import { registerManualRoutes } from './routes/manual.js';
import { registerCompGrantRoutes } from './routes/admin-comp-grants.js';
import { registerSigninCaptureRoutes } from './routes/signin-capture.js';
import { registerProjectCatalogRoutes } from './routes/project-catalog.js';
import { registerForumRoutes, getForumSeedHealth } from './routes/forum.js';
import { handleUpgrade as smRelayHandleUpgrade } from './sm-relay/router.js';
import { createLiveAppBackends } from './app-backends/live.js';
import { registerAppBackendRoutes } from './app-backends/http.js';
import { createAppBackendUpgrade } from './app-backends/socket.js';
import { engineVersions } from './engine-versions.js';
import { registerRealtimeRoutes } from './routes/realtime.js';
import { registerRoomRoutes, suspendRoomTables } from './routes/rooms.js';
import { handleUpgrade as realtimeHandleUpgrade } from './realtime/relay.js';
import { handleRoomUpgrade } from './rooms/socket.js';
import { registerLivescape } from './livescape.js';
import { registerSecurityHeaders, REQUEST_BODY_ENCODINGS } from './security-headers.js';
import { registerOgRoutes } from './og-routes.js';
import { registerRegistryInject } from './registry-inject.js';
import { registerListingMediaRoutes } from './routes/listing-media.js';
import { gitViewerOg, getGitViewerHealth } from './routes/tools/git-viewer.js';
import { loadOgProjects, type OgProject } from './og-meta.js';
import { loadBlogPosts } from './blog-posts.js';
import { projectNotFound } from './project-not-found.js';
import { registerProjectsHubRoutes } from './projects-hub.js';
import { registerExternalProjectRedirects } from './external-project-redirects.js';
import { registerBilkoProfileRoutes } from './bilko-profile-routes.js';
import { normalizeStaticMtimes, registerCrossOriginAssetCors, registerEncodingVary, registerStaticCorsTrim, registerVersionedMediaCache, setStaticCacheHeaders } from './static-cache.js';
import { createShutdown, drainWindowMs } from './shutdown.js';
import { registerEgressMeter, setStaticKnownSlugs } from './egress.js';
import { registerPageHitRecorder } from './page-hits.js';
import { isNonPagePath } from './non-page-paths.js';
import { registerClickBeacon } from './click-beacon.js';
import { registerSessionIdentity } from './session-identity.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = parseInt(process.env.PORT || '4000', 10);
const isProd = process.env.NODE_ENV === 'production';
console.log(`[Boot] NODE_ENV=${process.env.NODE_ENV}, isProd=${isProd}, __dirname=${__dirname}, cwd=${process.cwd()}`);

// Init DB before server starts accepting requests — fail closed if DB is unreachable
try {
  await initDb();
} catch (err) {
  console.error('[DB] Init failed, exiting:', err);
  process.exit(1);
}

// Registry into memory before any route can read it: imports the registry file while it is
// still the writer, then loads Bilko-DB. Readers use getRegistrySnapshot().
try {
  await initRegistry();
} catch (err) {
  console.error('[Registry] Init failed, exiting:', err);
  process.exit(1);
}

const app = Fastify({
  logger: { level: 'warn' },
  bodyLimit: 2 * 1024 * 1024, // 2MB max body
  // Render puts clients behind a proxy; trust X-Forwarded-For so req.ip is the real
  // client IP. Without this, all clients share the proxy IP and rate limiting is
  // effectively a single global bucket.
  trustProxy: true,
});

// Global error handler: 4xx keeps its status with a safe message; anything else
// is logged server-side and returns a generic 500 so internals never leak.
app.setErrorHandler((err: any, req, reply) => {
  const status = typeof err?.statusCode === 'number' ? err.statusCode : 500;
  if (status >= 400 && status < 500) {
    return reply.status(status).send({ error: err.validation ? 'Invalid request.' : (err.message || 'Bad request.') });
  }
  console.error(`[error] ${req.method} ${req.url}:`, err);
  return reply.status(500).send({ error: 'Something went wrong. Please try again.' });
});

// Raw body for Stripe webhook signature verification
app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
  (req as any).rawBody = body;
  try {
    done(null, JSON.parse((body as Buffer).toString()));
  } catch (err) {
    done(err as Error, undefined);
  }
});

// Livescape's API answers before CORS: customers' websites call it from any origin.
await registerLivescape(app);

// CORS — restrict to bilko.run in production
await app.register(cors, {
  origin: isProd
    ? ['https://bilko.run', 'https://www.bilko.run', 'https://clerk.bilko.run', 'https://accounts.bilko.run']
    : true,
  credentials: true,
});

// Security headers (CSP + HSTS + COOP + Permissions-Policy)
registerSecurityHeaders(app);

// Social-card routes + per-page OG meta injection. Must come right after the
// security-headers hook so it sees buffered, nonce-stamped HTML (and runs
// before compression). Registry/blog data is read once at boot.
// Resolved here (before the blog routes) because they scan for videos at boot.
const distCandidates = [
  resolve(__dirname, '..', '..', 'dist'),  // dist-server/server/ → dist/
  resolve(process.cwd(), 'dist'),           // cwd/dist/
  resolve(__dirname, '..', 'dist'),         // one level up
];
const distPath = distCandidates.find(p => existsSync(p)) ?? distCandidates[0];
{
  let projects: OgProject[] = [];
  try {
    projects = loadOgProjects();
  } catch (err) {
    app.log.error({ err }, 'og: failed to load project registry; using site default cards');
  }
  const blogPosts = loadBlogPosts()
    .filter(p => p.published)
    .map(p => ({ slug: p.slug, title: p.title, excerpt: p.excerpt }));
  registerOgRoutes(app, { projects, blogPosts, dynamic: [gitViewerOg], staticRoot: distPath });
}
// The live registry snapshot and card versions as JSON elements in every SPA shell
// (src/data/projectsRegistry.ts). Same staticRoot as the OG routes, so versions match og:image.
registerRegistryInject(app, { staticRoot: distPath });

// Owner-uploaded card media (/projects/<slug>/_media/<sha256>.<ext>) from the DB.
// Registered before @fastify/static so this specific route wins over the static
// bundle, its directory redirect, and the SPA fallback.
registerListingMediaRoutes(app);

// Registered after CORS so its onSend hook can drop the `Vary: Origin` that
// @fastify/cors stamps on every response — Cloudflare won't edge-cache
// anything that varies on a header other than Accept-Encoding, so without
// this the static tree stays DYNAMIC no matter what Cache-Control says.
// Versioned card videos (?v=<sha1>) go immutable first, so the trim sees `public`.
registerVersionedMediaCache(app);
registerStaticCorsTrim(app);
// Session Manager's embeddable widget (CROSS_ORIGIN_ASSET_PREFIXES) is loaded
// cross-origin by third-party sites: after cors and the trim, force ACAO: *.
registerCrossOriginAssetCors(app);

// Origin-side response compression. Render bills origin egress, and
// Cloudflare's edge compression only shrinks what the origin already paid to
// ship — without this, every JSON/HTML/JS/CSS response left Render at full
// uncompressed size (measured: a ~93 KB-on-the-wire snapshot response was
// costing ~733 KB of billed origin egress). Registered global (fastify-plugin
// under the hood, so it isn't encapsulated) and BEFORE the @fastify/static
// registration further down so static bundle responses flow through it too.
// Also registered after `registerSecurityHeaders` so its onSend hook — which
// injects the CSP nonce into HTML — runs first in the onSend chain and
// operates on plain text, not compressed bytes.
await app.register(compress, {
  // 1 KB: below this, gzip/brotli framing overhead and CPU cost outweigh the
  // bandwidth saved.
  threshold: 1024,
  encodings: ['br', 'gzip'],
  requestEncodings: REQUEST_BODY_ENCODINGS,
  // @fastify/compress's default compressible-types regex doesn't match
  // `application/javascript` (only `text/*`, `*/json`, `*/xml`, `*/text`,
  // `octet-stream`) — extend it to cover the static JS bundle explicitly.
  // Also lists `application/wasm` (e.g. Godot web builds) for the same
  // reason. Note: @fastify/compress's shouldCompress() already falls back to
  // mime-db's own `compressible` flag for any type this regex misses, and
  // mime-db marks both `application/javascript` and `application/wasm` as
  // compressible — so both would compress even without these entries. They're
  // kept explicit anyway as documentation of intent, not because they're
  // load-bearing today.
  // PNG/JPEG/WebP/woff2/etc. aren't compressible per mime-db either, so they
  // pass through untouched by either path.
  customTypes: /^text\/(?!event-stream)|(?:\+|\/)json(?:;|$)|(?:\+|\/)text(?:;|$)|(?:\+|\/)xml(?:;|$)|octet-stream(?:;|$)|javascript|^application\/wasm(?:;|$)/u,
});

// Static files with a build-time `.br`/`.gz` sibling are served precompressed
// (preCompressed below), which compress skips — this adds the Vary it would.
registerEncodingVary(app);

// Per-route egress accounting. Registered before the routes so its onSend hook
// sees every /api/* response.
registerEgressMeter(app);

// First-party visitor/session cookies (bilko_vid / bilko_sid) on HTML responses.
// Registered before the recorder and beacon so they can read req.bilkoIds.
registerSessionIdentity(app);

// Server-side page-hit recorder: every HTML document response (SPA shell, blog,
// static-path apps) lands in page_hits; flushed on a timer and on app.close().
registerPageHitRecorder(app);

// Inline CSP-nonced click beacon into every HTML document response.
registerClickBeacon(app);

// Register API routes
registerToolRoutes(app);
registerStripeRoutes(app);
registerWebProductRoutes(app);
registerServiceBookingRoutes(app);
registerFreeHourRoutes(app);
registerAgentBuyRoutes(app);
registerAgentStorefrontRoutes(app, { distPath });
registerSitemapRoutes(app, { distPath });
registerAgentKeyRoutes(app);
registerWalletRoutes(app);
registerPlayCurrencyRoutes(app);
registerMenuOrderRoutes(app);
registerAdminWebProductRoutes(app);
registerAdminBookingRoutes(app);
registerBlogRoutes(app, {
  videosRoot: isProd ? join(distPath, 'blog-videos') : join(process.cwd(), 'public', 'blog-videos'),
});
registerAnalyticsRoutes(app);
registerTelemetryRoutes(app);
registerSyntheticRoutes(app);
registerObservabilityRoutes(app);
registerAdminApiKeyRoutes(app);
registerAdminRegistryRoutes(app);
registerAdminSessionRoutes(app);
registerAdminFunnelRoutes(app);
registerSessionManagerUsageRoutes(app);
registerSecretsRoutes(app);
registerAdminInternalDeviceRoutes(app);
registerAdminGitViewerRoutes(app);
registerGameRoutes(app);
registerBilkoDbRoutes(app);
registerBilkoDbTeamRoutes(app);
registerAcademyRoutes(app);
registerProjectDataRoutes(app);
registerProjectFeedbackRoutes(app);
registerSmRelayRoutes(app);
registerSmRelayBoxRoutes(app);
registerSmRelayBoxIngestRoutes(app);
registerRealtimeRoutes(app);
registerRoomRoutes(app);
registerManualRoutes(app);
registerCompGrantRoutes(app);
registerSigninCaptureRoutes(app);
registerProjectCatalogRoutes(app);
registerForumRoutes(app);

// Generic forwarding of /projects/<slug>/api/* (HTTP + WebSocket) to each app's own server.
// The map is built from the registry snapshot's static-path host.backend fields and rebuilt on
// every registry change, so set_app_backend applies without a deploy; a valid env APP_BACKENDS
// entry overrides the registry for its slug. Neither set means nothing is forwarded.
const appBackends = createLiveAppBackends({ envRaw: process.env.APP_BACKENDS });
registerAppBackendRoutes(app, appBackends.current);
const appBackendSockets = createAppBackendUpgrade(appBackends.current);
app.addHook('preClose', async () => {
  appBackends.stop();
  appBackendSockets.closeAll();
});

// Boot-time secret age check
try {
  const secretRows = await dbAll<{ name: string; last_rotated_at: number | null }>(
    `SELECT name, last_rotated_at FROM secret_metadata`,
  );
  const nowSec = Math.floor(Date.now() / 1000);
  for (const r of secretRows) {
    if (!r.last_rotated_at) {
      app.log.warn(`secret ${r.name}: never rotated (or unknown). Run runbook.`);
      continue;
    }
    const days = (nowSec - r.last_rotated_at) / 86400;
    if (days > 180) app.log.error(`secret ${r.name}: ${Math.floor(days)} days old. ROTATE NOW.`);
    else if (days > 90) app.log.warn(`secret ${r.name}: ${Math.floor(days)} days old. Schedule rotation.`);
  }
} catch { /* non-fatal — table may not exist on very first boot before migration */ }

// Health check
app.get('/api/health', async () => ({
  status: 'alive',
  uptime: process.uptime(),
  // Hosted Git Viewer builds: token presence (never the value) + GitHub budget.
  gitViewer: getGitViewerHealth(),
  forum: getForumSeedHealth(),
  // Slug -> source of the current map; origins stay out of the public health response.
  appBackends: appBackends.sources(),
  // Slug -> installed engine package version, read once per process.
  engines: engineVersions(),
}));

// In production, serve the Vite build
if (isProd) {
  // Candidates are tried in order — __dirname varies between local and Render
  console.log(`[Static] dist at: ${distPath} (exists: ${existsSync(distPath)}, tried: ${distCandidates.join(', ')})`);
  if (existsSync(distPath)) {
    // Bounds static egress cardinality to the published apps in this dist —
    // see server/egress.ts setStaticKnownSlugs().
    setStaticKnownSlugs(distPath);

    // Make every ETag content-addressed before anything is served. A deploy's
    // git checkout rewrites all mtimes, and send's default ETag is
    // `W/"<size>-<mtime>"`, so without this every deploy busted every
    // visitor's cache for every unchanged file. See server/static-cache.ts.
    const norm = normalizeStaticMtimes(distPath);
    console.log(
      `[Static] mtime normalization: ${norm.changed}/${norm.files} files rewritten ` +
      `(${(norm.bytes / 1048576).toFixed(0)} MB hashed, ${norm.ms} ms)`,
    );

    await app.register(staticPlugin, {
      root: distPath,
      prefix: '/',
      // send must not emit its own Cache-Control: @fastify/static applies
      // send's headers AFTER setHeaders, so send would win the collision and
      // we'd be back to `public, max-age=0` on everything.
      cacheControl: false,
      // Per-file lifetimes — immutable for content-hashed bundles, revalidate
      // for HTML, short shared TTL for unhashed project assets.
      setHeaders: (res, path) => setStaticCacheHeaders(res, path),
      // Serve the `.br`/`.gz` siblings the build writes (server/precompress.ts)
      // instead of compressing on every request: a disk read with a
      // Content-Length, not ~3 MB/s of origin brotli for a 61 MB game build.
      preCompressed: true,
      // 301 missing-trailing-slash → with-slash for directory indexes.
      // Without this, a request to `/projects/game-academy` looks for a
      // file (not a dir), 404s, and falls through to the SPA which then
      // routes via React Router → wrong page. With redirect:true the
      // client gets a 301 to `/projects/game-academy/` and serves the
      // game's `index.html` instead. Only triggers when an index.html
      // exists in the corresponding dist directory, so other routes
      // (e.g. `/products/page-roast`) are unaffected.
      redirect: true,
    });

    const indexHtml = readFileSync(resolve(distPath, 'index.html'), 'utf-8');

    // /projects served directly; /projects/ 301s to it (see projects-hub.ts)
    registerProjectsHubRoutes(app, indexHtml);
    // external-url slugs 302 to host.url (see external-project-redirects.ts)
    registerExternalProjectRedirects(app);
    registerBilkoProfileRoutes(app, indexHtml);

    // SPA fallback — the OG onSend hook (registerOgRoutes) injects route-specific tags
    //
    // MUST `return reply.send(...)`, not a bare `reply.send(...)`. This handler
    // is async, and Fastify's wrapThenable resolves an async handler's promise
    // as soon as the function body finishes — but `reply.sent` only flips true
    // once the raw HTTP response has actually finished writing (writableEnded),
    // which happens after our async onSend hooks (CSP nonce injection, egress
    // metering) resolve. A bare `reply.send()` call lets the handler's promise
    // resolve while `reply.sent` is still false, so Fastify thinks nothing was
    // sent and calls `reply.send(undefined)` again — racing the in-flight
    // write and throwing an uncaught ERR_HTTP_HEADERS_SENT that kills the
    // process. `return reply.send(...)` makes the async function await Reply's
    // own thenable (which resolves only once the response truly ends), so
    // wrapThenable never double-sends.
    app.setNotFoundHandler(async (req, reply) => {
      if (req.url.startsWith('/api')) {
        return reply.status(404).send({ error: 'Not found' });
      }
      const path = req.url.split('?')[0];
      // A missing blog video must 404, not fall through to the SPA shell.
      if (path.startsWith('/blog-videos/')) {
        return reply.status(404).type('text/plain').send('Not found');
      }
      // Unknown paths deeper than a /projects/<slug>/ root: real 404 with a
      // body that fits the request (sibling 404.html, plain text, or a page).
      const deep = projectNotFound(path, distPath);
      if (deep) {
        if (deep.kind === 'sibling-404') {
          return reply
            .status(404)
            .header('cache-control', 'private, no-store')
            .type('text/html')
            .send(readFileSync(deep.file, 'utf-8'));
        }
        if (deep.kind === 'plain') {
          return reply
            .status(404)
            .header('cache-control', 'public, max-age=300')
            .type('text/plain')
            .send('Not found');
        }
        if (deep.published) {
          const html =
            `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
            `<meta name="viewport" content="width=device-width,initial-scale=1">` +
            `<title>Page not found — bilko.run</title></head>` +
            `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">` +
            `<h1>Page not found</h1>` +
            `<p><a href="/projects/${deep.slug}/">Back to this project</a> · <a href="/">bilko.run home</a></p>` +
            `</body></html>`;
          return reply
            .status(404)
            .header('cache-control', 'private, no-store')
            .type('text/html')
            .send(html);
        }
        reply.status(404);
      }
      // A /projects/<slug>/ root the static plugin didn't serve has no
      // published bundle: real 404 status. The SPA renders a terminal
      // "not published" page there (src/lib/projectPaths.ts), never a redirect.
      if (/^\/projects\/[^/]+\/(?:index\.html)?$/.test(path)) reply.status(404);
      // Scanner probes (/.env, /wp-config.php) and missing files (/assets/x.js)
      // are never SPA pages: same shell body, but a real 404 status.
      if (isNonPagePath(path)) reply.status(404);
      // Never cacheable: the onSend hook stamps a per-request CSP nonce into
      // this HTML, so a shared or reused copy would carry a nonce that no
      // longer matches the response's CSP header.
      reply.header('cache-control', 'private, no-store');
      return reply.type('text/html').send(indexHtml);
    });
  }
}

// Registered in dev and prod. In prod it comes AFTER staticPlugin so the GET
// handler's reply.sendFile() fallback (a staticPlugin decorator) exists; in dev
// (or prod without dist/) there is no decorator, the handler feature-detects
// that and answers a JSON 404 'no events yet' instead of throwing.
registerProjectEventsRoutes(app);

try {
  await app.listen({ port: PORT, host: '0.0.0.0' });
  // WebSocket upgrades, same-origin. Each handler claims only its own path and
  // returns false otherwise: the app-backend forwarder (/projects/<slug>/api/,
  // from the live registry map), then the Session Manager web-remote relay, then the
  // realtime input relay (/api/realtime/rooms/:roomId), then the GameRoom
  // socket (/api/rooms/socket/:roomId).
  app.server.on('upgrade', (req, socket, head) => {
    try {
      const handled = appBackendSockets.handleUpgrade(req, socket as any, head)
        || smRelayHandleUpgrade(req, socket as any, head)
        || realtimeHandleUpgrade(req, socket as any, head)
        || handleRoomUpgrade(req, socket as any, head);
      if (!handled) socket.destroy();
    } catch {
      socket.destroy();
    }
  });
  console.log(`Bilko.run server running on http://0.0.0.0:${PORT}`);

  // Graceful shutdown. Render sends SIGTERM to the old instance on deploy;
  // in-flight downloads drain before exit (server/shutdown.ts). preClose hooks
  // close the WebSocket relays and flush the meters first; onClose hooks run
  // once the last response has finished.
  // preClose saves and suspends every live GameRoom table before its sockets close.
  const shutdown = createShutdown(app, {
    drainMs: drainWindowMs(process.env.SHUTDOWN_DRAIN_SECONDS),
    preClose: suspendRoomTables,
  });
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
} catch (err) {
  console.error('Failed to start server:', err);
  process.exit(1);
}
