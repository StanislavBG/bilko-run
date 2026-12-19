/**
 * Session identity constants shared by the server (server/session-identity.ts) and the
 * host SPA (src/lib/telemetry.ts). packages/host-kit keeps its own copy (it cannot
 * import host code); tests/session-identity.test.ts fails if that copy drifts.
 */
export const VID_COOKIE = 'bilko_vid';
export const SID_COOKIE = 'bilko_sid';
export const VID_MAX_AGE_S = 31536000;
export const SID_IDLE_S = 1800;

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
