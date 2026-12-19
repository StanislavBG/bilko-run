import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import { initDb, dbRun, dbAll } from '../server/db.js';

const listLineItems = vi.fn(async () => ({ data: [] as unknown[] }));

vi.mock('../server/services/stripe.js', () => ({
  getStripe: () => ({ checkout: { sessions: { listLineItems } } }),
  isStripeConfigured: () => true,
  isAudienceDecoderConfigured: () => true,
  hasActiveSubscription: async () => false,
  hasPurchased: async () => false,
  getCustomerStripeId: async () => null,
  upsertCustomer: async () => {},
  saveSubscription: async () => {},
  updateSubscriptionStatus: async () => {},
  updateSubscriptionPeriod: async () => {},
  saveOneTimePurchase: async () => {},
  priceToPlanTier: () => 'pro',
  hasActiveSubscriptionLive: async () => false,
}));
vi.mock('../server/services/tokens.js', () => ({
  creditTokens: async () => {}, grantFreeTokens: async () => {}, hasTokenAccount: async () => true,
}));

const SID = '11111111-1111-4111-8111-111111111111';
const VID = '22222222-2222-4222-8222-222222222222';
const META_SID = '33333333-3333-4333-8333-333333333333';

async function deliver(type: string, object: Record<string, unknown>): Promise<number> {
  const { registerStripeRoutes } = await import('../server/routes/stripe.js');
  const app = Fastify();
  registerStripeRoutes(app);
  const res = await app.inject({ method: 'POST', url: '/api/stripe/webhook', payload: { type, data: { object } } });
  await app.close();
  return res.statusCode;
}

const rows = (event: string) => dbAll<{ tool: string; metadata: string; session_id: string | null; visitor_id: string | null; record_id: string }>(
  'SELECT tool, metadata, session_id, visitor_id, record_id FROM funnel_events WHERE event = ?', event);

async function seedStart(csId: string, isAdmin = 0): Promise<void> {
  await dbRun(
    'INSERT INTO funnel_events (event, tool, metadata, session_id, visitor_id, is_admin) VALUES (?, ?, ?, ?, ?, ?)',
    'checkout_start', 'bilko', JSON.stringify({ checkout_session_id: csId }), SID, VID, isAdmin);
}

const completed = (id: string, metadata: Record<string, string> = {}) => ({
  id, mode: 'payment', client_reference_id: 'buyer@test.com', customer_details: { email: 'buyer@test.com' },
  customer: 'cus_flow_1', payment_intent: 'pi_flow_1', amount_total: 500, metadata,
});

describe('checkout flow-step rows from the Stripe webhook', () => {
  const OLD_ENV = process.env;
  beforeAll(async () => { await initDb(); });
  beforeEach(async () => {
    process.env = { ...OLD_ENV, NODE_ENV: 'test' };
    delete process.env.STRIPE_WEBHOOK_SECRET;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await dbRun('DELETE FROM funnel_events');
  });
  afterEach(() => { process.env = OLD_ENV; vi.restoreAllMocks(); });

  it('completed -> one checkout.success row carrying the checkout_start ids', async () => {
    await seedStart('cs_flow_ok');
    expect(await deliver('checkout.session.completed', completed('cs_flow_ok', { offer: 'credits-5' }))).toBe(200);
    const r = await rows('checkout.success');
    expect(r).toHaveLength(1);
    expect(r[0].tool).toBe('bilko');
    expect(r[0].session_id).toBe(SID);
    expect(r[0].visitor_id).toBe(VID);
    expect(r[0].record_id).toBe('checkout:cs_flow_ok:success');
    expect(JSON.parse(r[0].metadata)).toEqual({ flow: 'checkout', step: 'success', product: 'credits-5' });
    expect(r[0].metadata).not.toContain('buyer@test.com');
    expect(r[0].metadata).not.toContain('cus_');
    expect(r[0].metadata).not.toContain('500');
  });

  it('falls back to bilko_sid/bilko_vid metadata when no checkout_start row exists', async () => {
    await deliver('checkout.session.completed', completed('cs_flow_meta', { bilko_sid: META_SID, bilko_vid: VID }));
    const r = await rows('checkout.success');
    expect(r).toHaveLength(1);
    expect(r[0].session_id).toBe(META_SID);
  });

  it('expired -> one checkout.cancel row; a duplicate delivery inserts nothing', async () => {
    await seedStart('cs_flow_exp');
    const obj = { id: 'cs_flow_exp', metadata: { offer: 'credits-5' } };
    expect(await deliver('checkout.session.expired', obj)).toBe(200);
    expect(await deliver('checkout.session.expired', obj)).toBe(200);
    const r = await rows('checkout.cancel');
    expect(r).toHaveLength(1);
    expect(JSON.parse(r[0].metadata)).toEqual({ flow: 'checkout', step: 'cancel', product: 'credits-5' });
    expect(r[0].session_id).toBe(SID);
  });

  it('expired with neither a checkout_start row nor bilko_sid writes no cancel row', async () => {
    await deliver('checkout.session.expired', { id: 'cs_flow_anon', metadata: {} });
    expect(await rows('checkout.cancel')).toHaveLength(0);
  });

  it('duplicate completed delivery inserts one row', async () => {
    await seedStart('cs_flow_dup');
    await deliver('checkout.session.completed', completed('cs_flow_dup'));
    await deliver('checkout.session.completed', completed('cs_flow_dup'));
    expect(await rows('checkout.success')).toHaveLength(1);
  });

  it('wallet top-up -> product credits', async () => {
    await seedStart('cs_flow_wallet');
    await deliver('checkout.session.completed', {
      ...completed('cs_flow_wallet', { wallet_topup: '500', wallet_email: 'b@test.com' }),
      payment_status: 'paid', amount_subtotal: 500, payment_intent: null,
    });
    const r = await rows('checkout.success');
    expect(r).toHaveLength(1);
    expect(JSON.parse(r[0].metadata).product).toBe('credits');
  });

  it('payment link with no metadata -> product payment-link', async () => {
    await seedStart('cs_flow_plink');
    await deliver('checkout.session.completed', { ...completed('cs_flow_plink'), payment_link: 'plink_1' });
    const r = await rows('checkout.success');
    expect(r).toHaveLength(1);
    expect(JSON.parse(r[0].metadata).product).toBe('payment-link');
  });

  it('empty payment_link and no metadata -> product unknown', async () => {
    await seedStart('cs_flow_noplink');
    await deliver('checkout.session.completed', { ...completed('cs_flow_noplink'), payment_link: '' });
    const r = await rows('checkout.success');
    expect(r).toHaveLength(1);
    expect(JSON.parse(r[0].metadata).product).toBe('unknown');
  });

  it('skips owner and test sessions', async () => {
    await seedStart('cs_flow_owner', 1);
    await deliver('checkout.session.completed', completed('cs_flow_owner'));
    await deliver('checkout.session.completed', completed('cs_flow_test', { test: 'true', bilko_sid: META_SID }));
    await deliver('checkout.session.completed', completed('cs_flow_ip', { owner_ip: 'true', bilko_sid: META_SID }));
    await deliver('checkout.session.expired', { id: 'cs_flow_owner', metadata: {} });
    expect(await rows('checkout.success')).toHaveLength(0);
    expect(await rows('checkout.cancel')).toHaveLength(0);
  });
});
