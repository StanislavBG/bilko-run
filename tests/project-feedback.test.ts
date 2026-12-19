import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { initDb, dbRun, dbGet, getClient } from '../server/db.js';
import { registerProjectFeedbackRoutes } from '../server/routes/project-feedback.js';
import { registerProjectDataRoutes } from '../server/routes/project-data.js';
import { registerProjectEventsRoutes } from '../server/routes/project-events.js';

const TOKEN = 'test-snapshot-token';
process.env.PROJECT_SNAPSHOT_TOKEN = TOKEN;

const app = Fastify({ logger: false, bodyLimit: 8 * 1024 * 1024 });
registerProjectFeedbackRoutes(app);
registerProjectDataRoutes(app);
registerProjectEventsRoutes(app);

beforeAll(async () => {
  await initDb();
  await app.ready();
});

beforeEach(async () => {
  await dbRun('DELETE FROM project_feedback');
  await dbRun('DELETE FROM project_feedback_images');
});

const SLUG = 'social-signals-trader';
const URL = `/api/projects/${SLUG}/feedback`;

// The public POST is per-IP rate limited (10/min) and the bucket is
// process-global, so every submit here uses a distinct synthetic IP.
let ipSeq = 0;
function submit(body: Record<string, unknown>) {
  ipSeq += 1;
  return app.inject({
    method: 'POST',
    url: URL,
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': `10.0.0.${ipSeq}` },
    body: JSON.stringify({
      target: { kind: 'component', id: 'equity-curve' },
      type: 'feedback',
      title: 'Test title',
      description: 'Test description',
      ...body,
    }),
  });
}

function pull(query = '', token = TOKEN, slug = SLUG) {
  return app.inject({
    method: 'GET',
    url: `/api/projects/${slug}/feedback${query}`,
    headers: { authorization: `Bearer ${token}` },
  });
}

function moderate(id: string, body: unknown, token: string | null = TOKEN, slug = SLUG) {
  ipSeq += 1;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'cf-connecting-ip': `10.1.0.${ipSeq}`,
  };
  if (token) headers['authorization'] = `Bearer ${token}`;
  return app.inject({
    method: 'POST',
    url: `/api/projects/${slug}/feedback/${id}/moderate`,
    headers,
    body: JSON.stringify(body),
  });
}

describe('parentId passthrough', () => {
  it('stores a submitted parentId and echoes it back on GET', async () => {
    const parent = await submit({});
    const parentId = parent.json().id as string;

    const child = await submit({ parentId, title: 'A reply' });
    expect(child.statusCode).toBe(201);
    expect(child.json().parentId).toBe(parentId);

    const items = pullItems(await pull());
    const reply = items.find((i) => i.title === 'A reply');
    expect(reply.parentId).toBe(parentId);
  });

  it('treats parentId as opaque — a dangling id is stored unchanged', async () => {
    await submit({ parentId: 'fb_does_not_exist' });
    const items = pullItems(await pull());
    expect(items[0].parentId).toBe('fb_does_not_exist');
  });

  it('omitting parentId yields null, not undefined', async () => {
    const res = await submit({});
    expect(res.json().parentId).toBeNull();
    expect(pullItems(await pull())[0].parentId).toBeNull();
  });
});

describe('moderation route', () => {
  it('requires a bearer token', async () => {
    const id = (await submit({})).json().id as string;
    expect((await moderate(id, { action: 'archive' }, null)).statusCode).toBe(401);
    expect((await moderate(id, { action: 'archive' }, 'wrong')).statusCode).toBe(401);
  });

  it('rejects an unknown action', async () => {
    const id = (await submit({})).json().id as string;
    expect((await moderate(id, { action: 'nuke' })).statusCode).toBe(400);
  });

  it('404s on an unknown feedback id', async () => {
    expect((await moderate('fb_nope', { action: 'archive' })).statusCode).toBe(404);
  });

  it('archives and surfaces the state through GET', async () => {
    const id = (await submit({})).json().id as string;
    const res = await moderate(id, { action: 'archive', reason: 'stale topic' });
    expect(res.statusCode).toBe(200);
    expect(res.json().action).toBe('archive');
    expect(typeof res.json().moderatedAt).toBe('string');

    const item = pullItems(await pull())[0];
    expect(item.moderation.action).toBe('archived');
    expect(item.moderation.reason).toBe('stale topic');
  });

  it('delete HIDES rather than purges, so the puller cannot resurrect it', async () => {
    const id = (await submit({})).json().id as string;
    expect((await moderate(id, { action: 'delete' })).statusCode).toBe(200);

    const row = await dbGet('SELECT id, moderation_action FROM project_feedback WHERE id = ?', id);
    expect(row).toBeTruthy();
    expect((row as { moderation_action: string }).moderation_action).toBe('deleted');

    expect(pullItems(await pull())[0].moderation.action).toBe('deleted');
  });

  it('unarchive and restore clear the state', async () => {
    const id = (await submit({})).json().id as string;
    await moderate(id, { action: 'delete' });
    expect((await moderate(id, { action: 'restore' })).statusCode).toBe(200);
    expect(pullItems(await pull())[0].moderation).toBeNull();

    await moderate(id, { action: 'archive' });
    await moderate(id, { action: 'unarchive' });
    expect(pullItems(await pull())[0].moderation).toBeNull();
  });

  it('cannot moderate another project\'s row', async () => {
    const id = (await submit({})).json().id as string;
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/other-project/feedback/${id}/moderate`,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, 'cf-connecting-ip': '10.2.0.1' },
      body: JSON.stringify({ action: 'archive' }),
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('moderatedSince cursor', () => {
  it('re-admits an already-pulled row whose moderation changed', async () => {
    const id = (await submit({})).json().id as string;
    const first = await pull();
    const nextSince = first.json().nextSince as string;

    // Incremental pull with only the created_at cursor sees nothing new.
    expect(pullItems(await pull(`?since=${encodeURIComponent(nextSince)}`))).toHaveLength(0);

    await moderate(id, { action: 'archive' });

    // Same cursor, plus the moderation cursor → the row comes back.
    const again = pullItems(await pull(`?since=${encodeURIComponent(nextSince)}&moderatedSince=1970-01-01T00:00:00Z`));
    expect(again).toHaveLength(1);
    expect(again[0].moderation.action).toBe('archived');
  });

  it('never regresses nextSince when a page holds only re-admitted rows', async () => {
    const id = (await submit({})).json().id as string;
    const nextSince = (await pull()).json().nextSince as string;
    await moderate(id, { action: 'archive' });

    const res = await pull(`?since=${encodeURIComponent(nextSince)}&moderatedSince=1970-01-01T00:00:00Z`);
    expect(new Date(res.json().nextSince as string).getTime()).toBeGreaterThanOrEqual(new Date(nextSince).getTime());
    expect(typeof res.json().nextModeratedSince).toBe('string');
  });
});

function setStatus(id: string, body: unknown, token: string | null = TOKEN, slug = SLUG) {
  ipSeq += 1;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'cf-connecting-ip': `10.3.0.${ipSeq}`,
  };
  if (token) headers['authorization'] = `Bearer ${token}`;
  return app.inject({
    method: 'POST',
    url: `/api/projects/${slug}/feedback/${id}/status`,
    headers,
    body: JSON.stringify(body),
  });
}

function lookup(body: unknown, slug = SLUG) {
  ipSeq += 1;
  return app.inject({
    method: 'POST',
    url: `/api/projects/${slug}/feedback/status-lookup`,
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': `10.4.0.${ipSeq}` },
    body: JSON.stringify(body),
  });
}

describe('submit receipt', () => {
  it('returns a 32-byte base64url receipt and stores only its sha256', async () => {
    const res = await submit({});
    expect(res.statusCode).toBe(201);
    const { id, receipt } = res.json() as { id: string; receipt: string };
    expect(receipt).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(receipt, 'base64url')).toHaveLength(32);

    const row = (await dbGet('SELECT * FROM project_feedback WHERE id = ?', id)) as Record<string, unknown>;
    expect(row.receipt_hash).toBe(createHash('sha256').update(receipt).digest('hex'));
    expect(Object.values(row)).not.toContain(receipt);
  });
});

describe('status route', () => {
  it('requires a bearer token', async () => {
    const id = (await submit({})).json().id as string;
    expect((await setStatus(id, { status: 'resolved' }, null)).statusCode).toBe(401);
    expect((await setStatus(id, { status: 'resolved' }, 'wrong')).statusCode).toBe(401);
  });

  it('rejects a bad status or note', async () => {
    const id = (await submit({})).json().id as string;
    expect((await setStatus(id, { status: 'done' })).statusCode).toBe(400);
    expect((await setStatus(id, {})).statusCode).toBe(400);
    expect((await setStatus(id, { status: 'resolved', note: 'x'.repeat(501) })).statusCode).toBe(400);
    expect((await setStatus(id, { status: 'resolved', note: 42 })).statusCode).toBe(400);
  });

  it('404s on an unknown id and on another project\'s row', async () => {
    expect((await setStatus('fb_nope', { status: 'resolved' })).statusCode).toBe(404);
    const id = (await submit({})).json().id as string;
    expect((await setStatus(id, { status: 'resolved' }, TOKEN, 'other-project')).statusCode).toBe(404);
  });

  it('sets status and surfaces it through GET; default is open', async () => {
    const id = (await submit({})).json().id as string;
    expect(pullItems(await pull())[0].status).toEqual({ value: 'open', note: null, at: null });

    const res = await setStatus(id, { status: 'in_progress', note: 'on it' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id, status: 'in_progress', note: 'on it' });
    expect(new Date(res.json().statusAt).toISOString()).toBe(res.json().statusAt);

    const item = pullItems(await pull())[0];
    expect(item.status.value).toBe('in_progress');
    expect(item.status.note).toBe('on it');
    expect(item.status.at).toBe(res.json().statusAt);
  });
});

describe('status lookup', () => {
  it('returns status only for matching receipts and never content', async () => {
    const a = (await submit({})).json() as { id: string; receipt: string };
    const b = (await submit({})).json() as { id: string; receipt: string };
    await setStatus(a.id, { status: 'resolved', note: 'fixed in 1.2' });

    const res = await lookup({
      items: [
        a,
        { id: b.id, receipt: a.receipt }, // wrong receipt for b
        { id: 'fb_nope', receipt: a.receipt }, // unknown id
      ],
    });
    expect(res.statusCode).toBe(200);
    const items = res.json().items as Record<string, unknown>[];
    expect(items).toHaveLength(1);
    expect(items[0]).toEqual({ id: a.id, status: 'resolved', note: 'fixed in 1.2', statusAt: expect.any(String) });
    expect(res.payload).not.toContain('Test title');
    expect(res.payload).not.toContain('Test description');

    const open = (await lookup({ items: [b] })).json().items;
    expect(open).toEqual([{ id: b.id, status: 'open', note: null, statusAt: null }]);
  });

  it('is slug-scoped', async () => {
    const a = (await submit({})).json() as { id: string; receipt: string };
    expect((await lookup({ items: [a] }, 'other-project')).json().items).toEqual([]);
  });

  it('never returns pre-receipt rows', async () => {
    const id = (await submit({})).json().id as string;
    await dbRun('UPDATE project_feedback SET receipt_hash = NULL WHERE id = ?', id);
    expect((await lookup({ items: [{ id, receipt: 'anything' }] })).json().items).toEqual([]);
  });

  it('validates the item list', async () => {
    expect((await lookup({})).statusCode).toBe(400);
    expect((await lookup({ items: [] })).statusCode).toBe(400);
    const tooMany = Array.from({ length: 101 }, (_, i) => ({ id: `fb_${i}`, receipt: 'r' }));
    expect((await lookup({ items: tooMany })).statusCode).toBe(400);
    expect((await lookup({ items: [{ id: 'fb_1' }] })).statusCode).toBe(400);
    expect((await lookup({ items: [{ id: 'fb_1', receipt: 'r'.repeat(201) }] })).statusCode).toBe(400);
  });
});

describe('status rides the moderatedSince cursor', () => {
  it('re-admits an already-pulled row whose status changed', async () => {
    const id = (await submit({})).json().id as string;
    const first = (await pull()).json();
    const nextSince = first.nextSince as string;
    const q = `?since=${encodeURIComponent(nextSince)}&moderatedSince=1970-01-01T00:00:00Z`;
    expect(pullItems(await pull(q))).toHaveLength(0);

    const statusAt = (await setStatus(id, { status: 'wontfix' })).json().statusAt as string;

    const res = await pull(q);
    expect(pullItems(res)).toHaveLength(1);
    expect(pullItems(res)[0].status.value).toBe('wontfix');
    expect(res.json().nextModeratedSince).toBe(statusAt);
  });
});

describe('images=none', () => {
  const dataUrl = `data:image/png;base64,${'A'.repeat(20_000)}`;

  it('drops the payload but keeps the metadata, shrinking the response', async () => {
    await submit({ image: { dataUrl, mime: 'image/png' } });

    const full = await pull();
    const lean = await pull('?images=none');

    expect(pullItems(full)[0].image.dataUrl).toContain('data:image/png');
    expect(pullItems(lean)[0].image.dataUrl).toBeNull();
    // Metadata survives, so the caller still knows a blob exists and how big.
    expect(pullItems(lean)[0].image.bytes).toBe(dataUrl.length);
    expect(pullItems(lean)[0].image.mime).toBe('image/png');
    expect(lean.payload.length).toBeLessThan(full.payload.length / 10);
  });

  it('items with no image are unaffected', async () => {
    await submit({});
    expect(pullItems(await pull('?images=none'))[0].image).toBeNull();
  });

  it('returns the exact item shape for an image row and a no-image row', async () => {
    const withImg = await submit({ title: 'With image', image: { dataUrl, mime: 'image/png' } });
    const noImg = await submit({ title: 'No image' });
    const items = pullItems(await pull('?images=none'));
    const byId = (id: string) => items.find((i) => i.id === id);
    const base = {
      route: null,
      type: 'feedback',
      description: 'Test description',
      target: { kind: 'component', id: 'equity-curve', label: null },
      client: null,
      context: null,
      snapshotGeneratedAt: null,
      parentId: null,
      moderation: null,
      status: { value: 'open', note: null, at: null },
    };
    expect(byId(withImg.json().id)).toEqual({
      ...base,
      id: withImg.json().id,
      receivedAt: expect.any(String),
      title: 'With image',
      image: { dataUrl: null, mime: 'image/png', bytes: dataUrl.length },
      images: [{ dataUrl: null, mime: 'image/png', bytes: dataUrl.length }],
    });
    expect(byId(noImg.json().id)).toEqual({
      ...base,
      id: noImg.json().id,
      receivedAt: expect.any(String),
      title: 'No image',
      image: null,
      images: [],
    });
  });
});

describe('multiple images', () => {
  const png = `data:image/png;base64,${'P'.repeat(3_000)}`;
  const jpeg = `data:image/jpeg;base64,${'J'.repeat(4_000)}`;
  const webp = `data:image/webp;base64,${'W'.repeat(5_000)}`;

  async function stored() {
    const rows = (await dbGet<{ n: number }>('SELECT COUNT(*) AS n FROM project_feedback'))!.n;
    const images = (await dbGet<{ n: number }>('SELECT COUNT(*) AS n FROM project_feedback_images'))!.n;
    return { rows, images };
  }

  it('stores 3 images, answers imageCount 3, and GET returns them in order', async () => {
    const res = await submit({
      // A client `mime` that disagrees with the data URL is not what gets stored.
      images: [{ dataUrl: png, mime: 'image/png' }, { dataUrl: jpeg, mime: 'image/gif' }, { dataUrl: webp }],
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ imageCount: 3, parentId: null });

    const item = pullItems(await pull())[0];
    expect(item.images).toEqual([
      { dataUrl: png, mime: 'image/png', bytes: png.length },
      { dataUrl: jpeg, mime: 'image/jpeg', bytes: jpeg.length },
      { dataUrl: webp, mime: 'image/webp', bytes: webp.length },
    ]);
    // Existing readers of the single `image` see the first one.
    expect(item.image).toEqual({ dataUrl: png, mime: 'image/png', bytes: png.length });
  });

  it('fits 5 images at the per-image cap through the body limit', async () => {
    const big = (c: string) => `data:image/png;base64,${c.repeat(1_599_000)}`;
    const images = ['a', 'b', 'c', 'd', 'e'].map((c) => ({ dataUrl: big(c) }));
    const res = await submit({ images });
    expect(res.statusCode).toBe(201);
    expect(res.json().imageCount).toBe(5);
    const bytes = pullItems(await pull('?images=none'))[0].images.map((i) => i.bytes);
    expect(bytes).toEqual(images.map((i) => i.dataUrl.length));
  });

  it('refuses 6 images, a bad data URL, an oversize image or an oversize total, storing nothing', async () => {
    const six = await submit({ images: Array.from({ length: 6 }, () => ({ dataUrl: png })) });
    expect(six.statusCode).toBe(400);

    const bad = await submit({ images: [{ dataUrl: png }, { dataUrl: 'data:text/html;base64,PGI+' }] });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toContain('images[1]');

    for (const images of ['nope', { dataUrl: png }, [png], [{}], [null]]) {
      expect((await submit({ images })).statusCode).toBe(400);
    }

    const oneTooBig = `data:image/png;base64,${'A'.repeat(2_000_001 - 'data:image/png;base64,'.length)}`;
    expect(oneTooBig.length).toBe(2_000_001);
    const single = await submit({ images: [{ dataUrl: png }, { dataUrl: oneTooBig }] });
    expect(single.statusCode).toBe(413);
    expect(single.json().error).toContain('images[1] too large');

    // Each under the per-image cap, 8,500,110 together: the handler's own 413,
    // not the body limit's.
    const total = await submit({
      images: Array.from({ length: 5 }, () => ({ dataUrl: `data:image/png;base64,${'T'.repeat(1_700_000)}` })),
    });
    expect(total.statusCode).toBe(413);
    expect(total.json().error).toContain('in total');

    expect(await stored()).toEqual({ rows: 0, images: 0 });
  });

  it('still takes the legacy single image as imageCount 1', async () => {
    const res = await submit({ image: { dataUrl: jpeg, mime: 'image/jpeg' } });
    expect(res.statusCode).toBe(201);
    expect(res.json().imageCount).toBe(1);
    const item = pullItems(await pull())[0];
    expect(item.image).toEqual({ dataUrl: jpeg, mime: 'image/jpeg', bytes: jpeg.length });
    expect(item.images).toEqual([item.image]);
    expect(await stored()).toEqual({ rows: 1, images: 0 });
  });

  it('prefers images over a legacy image, and falls back to it when images is empty', async () => {
    const both = await submit({ title: 'Both', images: [{ dataUrl: webp }], image: { dataUrl: jpeg } });
    expect(both.json().imageCount).toBe(1);
    const empty = await submit({ title: 'Empty list', images: [], image: { dataUrl: jpeg } });
    expect(empty.json().imageCount).toBe(1);
    const items = pullItems(await pull());
    expect(items.find((i) => i.title === 'Both')!.images.map((i) => i.mime)).toEqual(['image/webp']);
    expect(items.find((i) => i.title === 'Empty list')!.images.map((i) => i.mime)).toEqual(['image/jpeg']);
  });

  it('answers imageCount 0 with no images', async () => {
    expect((await submit({})).json().imageCount).toBe(0);
    expect((await submit({ images: [] })).json().imageCount).toBe(0);
    expect((await submit({ image: { dataUrl: '' } })).json().imageCount).toBe(0);
    expect(await stored()).toEqual({ rows: 3, images: 0 });
  });

  it('images=none returns every image\'s metadata and never reads an image out of the database', async () => {
    await submit({ images: [{ dataUrl: png }, { dataUrl: jpeg }, { dataUrl: webp }] });
    await submit({ title: 'Plain' });

    const client = getClient();
    const spy = vi.spyOn(client, 'execute');
    let lean;
    let calls: unknown[] = [];
    try {
      lean = await pull('?images=none');
      calls = spy.mock.results.map((r) => r.value);
    } finally {
      spy.mockRestore();
    }
    const results = await Promise.all(calls);
    expect(results.length).toBeGreaterThan(0);
    for (const result of results) {
      for (const row of (result as { rows: Record<string, unknown>[] }).rows) {
        for (const v of Object.values(row)) {
          expect(typeof v === 'string' && v.startsWith('data:image')).toBe(false);
        }
      }
    }

    const item = pullItems(lean).find((i) => i.title === 'Test title')!;
    expect(item.images).toEqual([
      { dataUrl: null, mime: 'image/png', bytes: png.length },
      { dataUrl: null, mime: 'image/jpeg', bytes: jpeg.length },
      { dataUrl: null, mime: 'image/webp', bytes: webp.length },
    ]);
    expect(item.image).toEqual(item.images[0]);
    expect(pullItems(lean).find((i) => i.title === 'Plain')!.images).toEqual([]);
  });

  it('keeps each item\'s images apart', async () => {
    const a = (await submit({ title: 'A', images: [{ dataUrl: png }, { dataUrl: jpeg }] })).json().id as string;
    const b = (await submit({ title: 'B', images: [{ dataUrl: webp }, { dataUrl: png }, { dataUrl: jpeg }] })).json().id as string;
    const items = pullItems(await pull());
    const mimes = (id: string) => items.find((i) => i.id === id)!.images.map((i) => i.mime);
    expect(mimes(a)).toEqual(['image/png', 'image/jpeg']);
    expect(mimes(b)).toEqual(['image/webp', 'image/png', 'image/jpeg']);
  });
});

describe('per-project feedback tokens', () => {
  const OWN = 'test-feedback-token';

  function writeSnapshotAndEvent(token: string) {
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
    return Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/projects/${SLUG}/snapshot`,
        headers,
        body: JSON.stringify({ globals: {} }),
      }),
      app.inject({
        method: 'POST',
        url: `/api/projects/${SLUG}/events`,
        headers,
        body: JSON.stringify({ id: 1, line: '{}' }),
      }),
    ]);
  }

  beforeEach(() => {
    vi.stubEnv('PROJECT_FEEDBACK_TOKENS', `other-project:other-token, ${SLUG}:${OWN}`);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('opens every route of its own project\'s inbox', async () => {
    const id = (await submit({})).json().id as string;

    const read = await pull('', OWN);
    expect(read.statusCode).toBe(200);
    expect(pullItems(read)).toHaveLength(1);

    expect((await setStatus(id, { status: 'resolved' }, OWN)).statusCode).toBe(200);
    expect((await moderate(id, { action: 'archive' }, OWN)).statusCode).toBe(200);

    const item = pullItems(await pull())[0];
    expect(item.status.value).toBe('resolved');
    expect(item.moderation?.action).toBe('archived');
  });

  it('rejects a wrong bearer', async () => {
    const id = (await submit({})).json().id as string;
    for (const token of ['wrong', `${OWN}x`, OWN.replace(/.$/, 'X')]) {
      expect((await pull('', token)).statusCode).toBe(401);
      expect((await setStatus(id, { status: 'resolved' }, token)).statusCode).toBe(401);
      expect((await moderate(id, { action: 'archive' }, token)).statusCode).toBe(401);
    }
  });

  it('opens no other project', async () => {
    const id = (await submit({})).json().id as string;
    expect((await pull('', OWN, 'other-project')).statusCode).toBe(401);
    expect((await setStatus(id, { status: 'resolved' }, OWN, 'other-project')).statusCode).toBe(401);
    expect((await moderate(id, { action: 'archive' }, OWN, 'other-project')).statusCode).toBe(401);
    expect((await pull('', 'other-token')).statusCode).toBe(401);
  });

  it('cannot write a snapshot or an event', async () => {
    const [snapshot, event] = await writeSnapshotAndEvent(OWN);
    expect(snapshot.statusCode).toBe(401);
    expect(event.statusCode).toBe(401);
  });

  it('leaves PROJECT_SNAPSHOT_TOKEN working on every route', async () => {
    const id = (await submit({})).json().id as string;
    expect((await pull()).statusCode).toBe(200);
    expect((await setStatus(id, { status: 'resolved' })).statusCode).toBe(200);
    expect((await moderate(id, { action: 'archive' })).statusCode).toBe(200);

    const [snapshot, event] = await writeSnapshotAndEvent(TOKEN);
    expect(snapshot.statusCode).toBe(200);
    expect(event.statusCode).toBe(200);
  });

  it('keeps two tokens live for one project during a rotation', async () => {
    vi.stubEnv('PROJECT_FEEDBACK_TOKENS', `${SLUG}:old-token,${SLUG}:new-token`);
    expect((await pull('', 'old-token')).statusCode).toBe(200);
    expect((await pull('', 'new-token')).statusCode).toBe(200);
  });

  it('treats malformed entries as no token at all', async () => {
    vi.stubEnv('PROJECT_FEEDBACK_TOKENS', `${SLUG}:,${SLUG},:${OWN}`);
    for (const token of ['', SLUG, OWN]) expect((await pull('', token)).statusCode).toBe(401);
  });

  it('works without the shared token and 503s when a project has neither', async () => {
    vi.stubEnv('PROJECT_SNAPSHOT_TOKEN', '');
    expect((await pull('', OWN)).statusCode).toBe(200);
    expect((await pull('', OWN, 'third-project')).statusCode).toBe(503);
  });
});

interface Item {
  id: string;
  title: string;
  parentId: string | null;
  image: { dataUrl: string | null; mime: string | null; bytes: number } | null;
  images: Array<{ dataUrl: string | null; mime: string | null; bytes: number }>;
  moderation: { action: string; reason: string | null } | null;
  status: { value: string; note: string | null; at: string | null };
}
function pullItems(res: { json: () => unknown }): Item[] {
  return (res.json() as { items: Item[] }).items;
}

describe('context field', () => {
  it('stores a plain object and returns it deep-equal on GET', async () => {
    const context = {
      app: 'session-manager',
      version: '0.140.0',
      nested: { list: [1, 'two', { three: true }], nil: null, unicode: 'héllo ✓' },
    };
    const res = await submit({ context, title: 'With context' });
    expect(res.statusCode).toBe(201);
    const item = pullItems(await pull()).find((i) => i.id === res.json().id);
    expect(item.context).toEqual(context);
  });

  it('returns null when no context was sent', async () => {
    const res = await submit({});
    expect(pullItems(await pull())[0].context).toBeNull();
    expect(res.statusCode).toBe(201);
  });

  it('rejects a context that is not a plain JSON object, storing nothing', async () => {
    for (const context of [[1, 2], 'text', 42, true]) {
      const res = await submit({ context });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('context must be a JSON object');
    }
    const nullRes = await submit({ context: null });
    expect(nullRes.statusCode).toBe(400);
    expect(pullItems(await pull())).toHaveLength(0);
  });

  it('accepts exactly 262144 UTF-8 bytes and refuses one more with 413', async () => {
    const MAX = 262_144;
    // '{"k":""}' is 8 bytes; 'é' is 2 UTF-8 bytes, so pad with multi-byte chars.
    const overhead = Buffer.byteLength('{"k":""}', 'utf8');
    // n UTF-8 bytes, mostly 2-byte chars plus a 1-byte tail to hit n exactly.
    const filler = (n: number) => 'é'.repeat(Math.floor(n / 2)) + 'a'.repeat(n % 2);
    const atCap = { k: filler(MAX - overhead) };
    expect(Buffer.byteLength(JSON.stringify(atCap), 'utf8')).toBe(MAX);
    const ok = await submit({ context: atCap });
    expect(ok.statusCode).toBe(201);
    expect(pullItems(await pull()).find((i) => i.id === ok.json().id).context).toEqual(atCap);

    const over = { k: filler(MAX - overhead + 1) };
    expect(Buffer.byteLength(JSON.stringify(over), 'utf8')).toBe(MAX + 1);
    // The string is shorter than MAX in chars, so only a byte count catches it.
    expect(JSON.stringify(over).length).toBeLessThan(MAX);
    const big = await submit({ context: over });
    expect(big.statusCode).toBe(413);
    expect(big.json().error).toBe('context too large (max 262144 bytes)');
  });

  it('is never returned by the public status lookup', async () => {
    const a = (await submit({ context: { secret: 'ctx-marker-xyz' } })).json() as { id: string; receipt: string };
    const res = await lookup({ items: [a] });
    expect(res.statusCode).toBe(200);
    expect(res.json().items).toHaveLength(1);
    expect(res.payload).not.toContain('ctx-marker-xyz');
    expect(res.json().items[0]).not.toHaveProperty('context');
  });
});

describe('description cap', () => {
  it('takes a 5000-char description and refuses 5001', async () => {
    expect((await submit({ description: 'x'.repeat(5000) })).statusCode).toBe(201);
    const res = await submit({ description: 'x'.repeat(5001) });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('5000');
  });
});

describe('client field', () => {
  it('stores a client under 4000 chars and returns it', async () => {
    const client = { ua: 'test', w: 1280 };
    await submit({ client });
    expect(pullItems(await pull())[0].client).toEqual(client);
  });

  it('stores a client over 4000 chars as NULL, not a truncated prefix', async () => {
    const res = await submit({ client: { ua: 'x'.repeat(5000) } });
    expect(res.statusCode).toBe(201);
    const row = await dbGet<{ client_json: string | null }>(
      'SELECT client_json FROM project_feedback WHERE id = ?', res.json().id,
    );
    expect(row?.client_json).toBeNull();
    expect(pullItems(await pull())[0].client).toBeNull();
  });

  it('an unparsable stored client_json or context_json no longer breaks the GET', async () => {
    const bad = (await submit({ title: 'Broken' })).json().id as string;
    const good = (await submit({ title: 'Fine', client: { ok: 1 }, context: { ok: 2 } })).json().id as string;
    await dbRun(
      'UPDATE project_feedback SET client_json = ?, context_json = ? WHERE id = ?',
      '{"ua":"truncated', '{"half":', bad,
    );
    const res = await pull();
    expect(res.statusCode).toBe(200);
    const items = pullItems(res);
    const b = items.find((i) => i.id === bad);
    expect(b.client).toBeNull();
    expect(b.context).toBeNull();
    const g = items.find((i) => i.id === good);
    expect(g.client).toEqual({ ok: 1 });
    expect(g.context).toEqual({ ok: 2 });
  });
});
