import { randomUUID } from 'node:crypto';
import { claimFreeHour, claimedStarts } from './service-bookings.js';
import {
  EMAIL_RE, bookingConfirmationEmail, bookingNoticeEmail, organizerEmail, sendMail,
} from './mailer.js';
import { parseTopicTags } from '../../shared/free-hour-topics.js';
import { dbRun } from '../db.js';
import { SERVICE_SLOT_CONFIG, buildIcs, generateSlots } from '../../shared/service-slots.js';

// The one free-hour booking path: /book (via 'page') and the MCP tool (via 'mcp')
// share these checks, limits, DB claim, funnel event and calendar invite.

const PAGE = 'human-for-hire';
const rateCounts = new Map<string, { count: number; windowStart: number }>();

export function rateOk(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const entry = rateCounts.get(key);
  if (!entry || now - entry.windowStart > windowMs) {
    rateCounts.set(key, { count: 1, windowStart: now });
    if (rateCounts.size > 5000) {
      for (const [k, v] of rateCounts) if (now - v.windowStart > 3_600_000) rateCounts.delete(k);
    }
    return true;
  }
  entry.count += 1;
  return entry.count <= limit;
}

/** Per-IP free-hour booking limit (6 per hour), shared by every caller. */
export function freeHourRateOk(ip: string): boolean {
  return rateOk(`free-hour:${ip}`, 6, 3_600_000);
}

export async function listFreeHourSlots(now: number = Date.now()): Promise<{
  timeZone: string; durationMinutes: number; slots: { startMs: number; endMs: number }[];
}> {
  const config = SERVICE_SLOT_CONFIG[PAGE];
  const claimed = new Set(await claimedStarts(PAGE, now));
  return {
    timeZone: config.timeZone,
    durationMinutes: config.durationMinutes,
    slots: generateSlots(config, now)
      .filter((s) => !claimed.has(s.startMs))
      .map((s) => ({ startMs: s.startMs, endMs: s.endMs })),
  };
}

export type FreeHourVia = 'page' | 'mcp';

export interface FreeHourInput {
  email: string; topic: string; tags: string[]; name: string; startMs: number;
}

/** Validates the raw fields; null means 'invalid'. */
export function validateFreeHourInput(raw: {
  email: unknown; topic: unknown; tags: unknown; name?: unknown; startMs: unknown;
}): FreeHourInput | null {
  const email = typeof raw.email === 'string' ? raw.email.trim() : '';
  const topic = raw.topic === undefined || raw.topic === null ? '' : raw.topic;
  const name = raw.name === undefined || raw.name === null ? '' : raw.name;
  const { startMs } = raw;
  if (
    !email || email.length > 254 || !EMAIL_RE.test(email) ||
    typeof topic !== 'string' || topic.trim().length > 2000 ||
    typeof name !== 'string' || name.trim().length > 200 ||
    typeof startMs !== 'number' || !Number.isSafeInteger(startMs)
  ) return null;
  const tags = parseTopicTags(raw.tags);
  if (tags === null) return null;
  return { email, topic: topic.trim(), tags, name: name.trim(), startMs };
}

/** The open slot starting at startMs, or undefined when it is not offered or taken. */
export async function findOpenFreeHourSlot(startMs: number, now: number = Date.now()) {
  const claimed = new Set(await claimedStarts(PAGE, now));
  return generateSlots(SERVICE_SLOT_CONFIG[PAGE], now).find((s) => s.startMs === startMs && !claimed.has(s.startMs));
}

export type BookFreeHourResult =
  | { status: 'ok'; booking: { startMs: number; endMs: number }; emailed: boolean; ics: string; cancelToken: string }
  | { status: 'invalid' | 'slot_unavailable' | 'already_booked' };

export async function bookFreeHour(input: {
  email: unknown; topic: unknown; tags: unknown; name?: unknown; startMs: unknown;
  via: FreeHourVia; sessionId: string | null; visitorId: string | null; isInternal: 0 | 1;
}): Promise<BookFreeHourResult> {
  const v = validateFreeHourInput(input);
  if (!v) return { status: 'invalid' };
  const { email, topic: topicText, tags, name, startMs } = v;
  const config = SERVICE_SLOT_CONFIG[PAGE];
  const slot = await findOpenFreeHourSlot(startMs);
  if (!slot) return { status: 'slot_unavailable' };

  const token = 'free_' + randomUUID();
  const intake: Record<string, unknown> = { topic: topicText, tags, via: input.via };
  if (name) intake.name = name;
  const claim = await claimFreeHour({ pageSlug: PAGE, token, startMs, endMs: slot.endMs, email, intake });
  if (claim.status === 'taken') return { status: 'slot_unavailable' };
  if (claim.status === 'already_booked') return { status: 'already_booked' };

  try {
    // Visit ids + the booking id let /api/admin/funnel tie this free hour back
    // to the visit's UTM source (free_hours_booked). Never the cancel token.
    await dbRun(
      'INSERT INTO funnel_events (event, tool, metadata, session_id, visitor_id, path, is_internal) VALUES (?, ?, ?, ?, ?, ?, ?)',
      'free_hour_booked', PAGE, JSON.stringify({ booking_id: claim.booking.id, via: input.via }),
      input.sessionId, input.visitorId, input.via === 'mcp' ? '/mcp' : '/book', input.isInternal,
    );
  } catch (err: any) {
    console.error('[free-hour] funnel insert failed:', err?.message);
  }

  const meetingLink = (process.env.HFH_MEETING_LINK ?? '').trim();
  const ics = buildIcs({
    uid: `booking-${claim.booking.id}@bilko.run`,
    sequence: claim.booking.icsSequence,
    startMs,
    endMs: slot.endMs,
    summary: 'Free hour with Bilko',
    description: meetingLink ? `Meeting link: ${meetingLink}` : 'Bilko will email the meeting link before the session.',
    organizerName: 'Bilko',
    organizerEmail: organizerEmail(),
    attendeeEmail: email,
    location: meetingLink || 'Online',
  });

  let emailed = false;
  try {
    const result = await sendMail({
      to: email,
      ...bookingConfirmationEmail({
        offerName: 'Free hour with Bilko', startMs, timeZone: config.timeZone, meetingLink, icsContent: ics,
      }),
    });
    emailed = result.sent;
    await sendMail({
      to: process.env.BILKO_INBOX!,
      ...bookingNoticeEmail({
        offerName: 'Free hour', startMs, buyerEmail: email,
        intake: { repo: '-', broken: topicText, done: '-', contact: email },
      }),
    });
  } catch (err: any) {
    console.error('[free-hour] mail failed:', err?.message);
  }

  return { status: 'ok', booking: { startMs, endMs: slot.endMs }, emailed, ics, cancelToken: token };
}
