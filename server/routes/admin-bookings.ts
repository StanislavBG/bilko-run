import type { FastifyInstance } from 'fastify';
import { dbAll, dbGet } from '../db.js';
import { requireAdmin, ADMIN_EMAILS } from '../clerk.js';
import { FREE_HOUR_SLUG, listBookings } from '../services/service-bookings.js';
import { mailerConfigured } from '../services/mailer.js';

const DAY_MS = 86400000;
const PAID_HOUR_SLUG = 'bilko-hour';
const PAGE_SLUG = 'human-for-hire';
// One paid hour costs $100.00 = 10000 cents.
const PAID_HOUR_CENTS = 10000;

function ownerEmails(): string[] {
  return [...ADMIN_EMAILS, 'bilko@bilko.run', process.env.BILKO_INBOX]
    .filter((e): e is string => !!e)
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export function registerAdminBookingRoutes(app: FastifyInstance): void {
  app.get('/api/admin/bookings', async (req, reply) => {
    if (!await requireAdmin(req, reply)) return;
    reply.header('Cache-Control', 'no-store');
    const rawDays = parseInt(String((req.query as { days?: unknown })?.days ?? ''), 10);
    const days = Number.isFinite(rawDays) ? Math.min(365, Math.max(1, rawDays)) : 7;
    const sinceMs = Date.now() - days * DAY_MS;

    const owners = ownerEmails();
    const marks = owners.map(() => '?').join(', ');
    const notOwner = owners.length ? ` AND LOWER(email) NOT IN (${marks})` : '';

    const free = await dbGet<{ n: number }>(
      `SELECT COUNT(*) AS n FROM service_bookings WHERE slug = ? AND created_at >= ?${notOwner}`,
      FREE_HOUR_SLUG, sinceMs, ...owners,
    );
    const paid = await dbAll<{ email: string; amount_total: number | null; created_at: number }>(
      `SELECT email, amount_total, created_at FROM web_product_orders
        WHERE slug = ? AND created_at >= ?
          AND checkout_session_id NOT LIKE 'cs\\_test\\_%' ESCAPE '\\'${notOwner}
          AND NOT EXISTS (
            SELECT 1 FROM funnel_events
             WHERE event = 'checkout_start' AND is_admin = 1 AND json_valid(metadata)
               AND json_extract(metadata, '$.checkout_session_id') = web_product_orders.checkout_session_id)
        ORDER BY created_at`,
      PAID_HOUR_SLUG, sinceMs, ...owners,
    );

    const requests = await dbAll<{ id: number; email: string; when_text: string; topic: string; is_internal: number; created_at: number }>(
      'SELECT id, email, when_text, topic, is_internal, created_at FROM free_hour_time_requests WHERE created_at >= ? ORDER BY created_at DESC LIMIT 100',
      sinceMs,
    );
    const bookings = await listBookings({ pageSlug: PAGE_SLUG, fromMs: Date.now() });
    return {
      days,
      free_hours_booked: Number(free?.n ?? 0),
      paid_hours: paid.reduce((cents, o) => cents + Number(o.amount_total ?? 0), 0) / PAID_HOUR_CENTS,
      paid_orders: paid.map((o) => ({
        email: o.email,
        hours: Number(o.amount_total ?? 0) / PAID_HOUR_CENTS,
        createdAt: Number(o.created_at),
      })),
      mailer_configured: mailerConfigured(),
      time_requests: requests.map((r) => ({
        id: Number(r.id),
        email: r.email,
        when: r.when_text,
        topic: r.topic,
        internal: Number(r.is_internal) === 1,
        createdAt: Number(r.created_at),
      })),
      upcoming: bookings.map((b) => {
        const intake = b.intake as { topic?: unknown; tags?: unknown; name?: unknown } | null;
        const name = typeof intake?.name === 'string' ? intake.name.trim() : '';
        const note = typeof intake?.topic === 'string' ? intake.topic : '';
        const tags = Array.isArray(intake?.tags) ? intake.tags.filter((t): t is string => typeof t === 'string') : [];
        const joined = tags.join(', ');
        const base = joined && note ? `${joined} — ${note}` : joined || note;
        // Self's mail job shows topic as-is, so the booker's name rides inside it.
        const topic = name ? (base ? `Name: ${name} — ${base}` : `Name: ${name}`) : base;
        return {
          id: b.id,
          icsSequence: b.icsSequence,
          slug: b.slug,
          startMs: b.slotStartMs,
          endMs: b.slotEndMs,
          email: b.email,
          name,
          topic,
          tags,
          createdAt: b.createdAt,
        };
      }),
    };
  });
}
