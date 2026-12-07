import type { FastifyInstance } from 'fastify';
import { cancelFreeHour, claimedStarts, hasFreeHour, rescheduleFreeHour } from '../services/service-bookings.js';
import { EMAIL_RE, bookingNoticeEmail, organizerEmail, sendMail } from '../services/mailer.js';
import {
  bookFreeHour, findOpenFreeHourSlot, freeHourRateOk, rateOk, validateFreeHourInput,
} from '../services/free-hour-booking.js';
import { dbRun } from '../db.js';
import { readSessionIds } from '../session-identity.js';
import { internalFlag } from '../internal-traffic.js';
import { SERVICE_SLOT_CONFIG, buildIcs, generateSlots } from '../../shared/service-slots.js';

const PAGE = 'human-for-hire';

export function registerFreeHourRoutes(app: FastifyInstance): void {
  app.post(`/api/services/${PAGE}/free-hour`, { bodyLimit: 8192 }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!freeHourRateOk(req.ip)) return reply.status(429).send({ error: 'rate_limited' });

    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    if (b.website !== undefined && b.website !== '') return reply.status(400).send({ error: 'invalid' });

    if ((req.query as { dryRun?: unknown }).dryRun === '1') {
      const v = validateFreeHourInput({ email: b.email, topic: b.topic, tags: b.tags, name: b.name, startMs: b.startMs });
      if (!v) return reply.status(400).send({ error: 'invalid' });
      if (!await findOpenFreeHourSlot(v.startMs)) return reply.status(409).send({ error: 'slot_unavailable' });
      if (await hasFreeHour(v.email)) return reply.status(409).send({ error: 'already_booked' });
      return reply.status(200).send({ dryRun: true });
    }

    const { visitorId, sessionId } = readSessionIds(req.headers.cookie);
    const result = await bookFreeHour({
      email: b.email, topic: b.topic, tags: b.tags, name: b.name, startMs: b.startMs,
      via: 'page', sessionId, visitorId, isInternal: internalFlag(req),
    });
    if (result.status === 'invalid') return reply.status(400).send({ error: 'invalid' });
    if (result.status !== 'ok') return reply.status(409).send({ error: result.status });
    const { booking, emailed, ics, cancelToken } = result;
    return reply.status(201).send({ booking, emailed, ics, cancelToken });
  });

  app.post(`/api/services/${PAGE}/time-request`, { bodyLimit: 4096 }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const b = req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b)) return reply.status(400).send({ error: 'invalid' });
    const r = b as Record<string, unknown>;
    const email = typeof r.email === 'string' ? r.email.trim() : '';
    const when = typeof r.when === 'string' ? r.when.trim() : '';
    const topic = r.topic === undefined || r.topic === null ? '' : r.topic;
    if (
      !email || email.length > 254 || !EMAIL_RE.test(email) ||
      when.length < 1 || when.length > 500 ||
      typeof topic !== 'string' || topic.length > 2000 ||
      (r.website !== undefined && r.website !== '')
    ) {
      return reply.status(400).send({ error: 'invalid' });
    }
    if (!rateOk(`time-request:${req.ip}`, 3, 3_600_000)) return reply.status(429).send({ error: 'rate_limited' });
    // Stored only; Self's booking_notify job mails it from GET /api/admin/bookings.
    const { visitorId, sessionId } = readSessionIds(req.headers.cookie);
    await dbRun(
      'INSERT INTO free_hour_time_requests (email, when_text, topic, session_id, visitor_id, is_internal, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      email, when, topic.trim(), sessionId, visitorId, internalFlag(req), Date.now(),
    );
    return reply.status(201).send({ ok: true });
  });

  app.post(`/api/services/${PAGE}/free-hour/cancel`, { bodyLimit: 1024 }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!rateOk(`free-hour-cancel:${req.ip}`, 10, 60_000)) return reply.status(429).send({ error: 'rate_limited' });
    const token = (req.body as { token?: unknown } | null)?.token;
    if (typeof token !== 'string' || !/^free_[0-9a-f-]{36}$/.test(token)) {
      return reply.status(400).send({ error: 'invalid' });
    }
    const booking = await cancelFreeHour(token);
    if (!booking) return reply.status(404).send({ error: 'not_found' });
    try {
      const inbox = process.env.BILKO_INBOX;
      if (inbox) {
        await sendMail({
          to: inbox,
          ...bookingNoticeEmail({
            offerName: 'Cancelled: free hour', startMs: booking.slotStartMs, buyerEmail: booking.email,
            intake: { repo: '-', broken: '-', done: '-', contact: booking.email },
          }),
        });
      }
    } catch (err: any) {
      console.error('[free-hour] cancel notice failed:', err?.message);
    }
    return reply.status(200).send({ cancelled: true });
  });

  app.post(`/api/services/${PAGE}/free-hour/reschedule`, { bodyLimit: 1024 }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!rateOk(`free-hour-reschedule:${req.ip}`, 10, 60_000)) return reply.status(429).send({ error: 'rate_limited' });
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as { token?: unknown; startMs?: unknown };
    const { token, startMs } = b;
    if (
      typeof token !== 'string' || !/^free_[0-9a-f-]{36}$/.test(token) ||
      typeof startMs !== 'number' || !Number.isSafeInteger(startMs)
    ) {
      return reply.status(400).send({ error: 'invalid' });
    }
    const config = SERVICE_SLOT_CONFIG[PAGE];
    const now = Date.now();
    const claimed = new Set(await claimedStarts(PAGE, now));
    const slot = generateSlots(config, now).find((s) => s.startMs === startMs && !claimed.has(s.startMs));
    if (!slot) return reply.status(409).send({ error: 'slot_unavailable' });

    const moved = await rescheduleFreeHour(token, startMs, slot.endMs, now);
    if (moved.status === 'taken') return reply.status(409).send({ error: 'slot_unavailable' });
    if (moved.status === 'not_found') return reply.status(404).send({ error: 'not_found' });
    const { booking } = moved;

    const meetingLink = (process.env.HFH_MEETING_LINK ?? '').trim();
    const ics = buildIcs({
      uid: `booking-${booking.id}@bilko.run`,
      sequence: booking.icsSequence,
      startMs,
      endMs: slot.endMs,
      summary: 'Free hour with Bilko',
      description: meetingLink ? `Meeting link: ${meetingLink}` : 'Bilko will email the meeting link before the session.',
      organizerName: 'Bilko',
      organizerEmail: organizerEmail(),
      attendeeEmail: booking.email,
      location: meetingLink || 'Online',
    });

    try {
      const inbox = process.env.BILKO_INBOX;
      if (inbox) {
        await sendMail({
          to: inbox,
          ...bookingNoticeEmail({
            offerName: 'Rescheduled: free hour', startMs, buyerEmail: booking.email,
            intake: { repo: '-', broken: '-', done: '-', contact: booking.email },
          }),
        });
      }
    } catch (err: any) {
      console.error('[free-hour] reschedule notice failed:', err?.message);
    }
    return reply.status(200).send({ booking: { startMs, endMs: slot.endMs }, ics, cancelToken: token });
  });
}
