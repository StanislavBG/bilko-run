import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { initDb, dbGet } from '../server/db.js';
import { SERVICE_SLOT_CONFIG, generateSlots } from '../shared/service-slots.js';

const sendMailMock = vi.hoisted(() => vi.fn());
vi.mock('../server/services/mailer.js', async (orig) => ({
  ...(await orig<typeof import('../server/services/mailer.js')>()),
  sendMail: sendMailMock,
}));

const slots = () => generateSlots(SERVICE_SLOT_CONFIG['human-for-hire'], Date.now());
let svc: typeof import('../server/services/free-hour-booking.js');
const base = { tags: [], sessionId: null, visitorId: null, isInternal: 0 as const };

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.UTC(2026, 10, 2, 20));
  await initDb();
  svc = await import('../server/services/free-hour-booking.js');
});
afterAll(() => { vi.useRealTimers(); });
beforeEach(() => {
  process.env.BILKO_INBOX = 'inbox@bilko.run';
  sendMailMock.mockReset();
  sendMailMock.mockResolvedValue({ sent: true });
});

describe('bookFreeHour', () => {
  it('books via mcp: intake.via, funnel row via + /mcp path, two mails', async () => {
    const s = slots()[0];
    const r = await svc.bookFreeHour({ ...base, email: 'agent@example.com', topic: 'hi', name: ' Ada ', startMs: s.startMs, via: 'mcp' });
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') return;
    expect(r.booking).toEqual({ startMs: s.startMs, endMs: s.endMs });
    expect(r.ics).toContain('DTSTART');
    expect(sendMailMock).toHaveBeenCalledTimes(2);
    const row: any = await dbGet('SELECT * FROM service_bookings WHERE checkout_session_id = ?', r.cancelToken);
    expect(JSON.parse(row.intake_json)).toEqual({ topic: 'hi', tags: [], via: 'mcp', name: 'Ada' });
    const ev: any = await dbGet(
      "SELECT * FROM funnel_events WHERE event = 'free_hour_booked' AND json_extract(metadata, '$.booking_id') = ?", row.id);
    expect(JSON.parse(ev.metadata)).toEqual({ booking_id: row.id, via: 'mcp' });
    expect(ev.path).toBe('/mcp');
  });

  it('returns slot_unavailable for a taken slot and listFreeHourSlots omits it', async () => {
    const s = slots()[0];
    const r = await svc.bookFreeHour({ ...base, email: 'other@example.com', topic: '', startMs: s.startMs, via: 'mcp' });
    expect(r).toEqual({ status: 'slot_unavailable' });
    const list = await svc.listFreeHourSlots();
    expect(list.timeZone).toBe(SERVICE_SLOT_CONFIG['human-for-hire'].timeZone);
    expect(list.slots.some((x) => x.startMs === s.startMs)).toBe(false);
    expect(list.slots.some((x) => x.startMs === slots()[1].startMs)).toBe(true);
  });

  it('returns already_booked for a repeat email', async () => {
    const r = await svc.bookFreeHour({ ...base, email: 'Agent@Example.com', topic: '', startMs: slots()[1].startMs, via: 'mcp' });
    expect(r).toEqual({ status: 'already_booked' });
  });

  it('returns invalid for a bad email', async () => {
    const r = await svc.bookFreeHour({ ...base, email: 'nope', topic: '', startMs: slots()[1].startMs, via: 'mcp' });
    expect(r).toEqual({ status: 'invalid' });
  });
});
