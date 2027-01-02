import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import Fastify from 'fastify';

// Other products sell subscriptions from the same Stripe account, and this webhook
// receives their checkouts too. They must leave no trace on bilko.run.
const listLineItems = vi.fn();
vi.mock('stripe', () => ({
  default: class { checkout = { sessions: { listLineItems } }; },
}));

process.env.STRIPE_SECRET_KEY = 'sk_test_x';
process.env.STRIPE_PRICE_GITVIEWER = 'price_gv';
process.env.STRIPE_PRICE_CONTENTGRADE_PRO = 'price_pro';
delete process.env.STRIPE_WEBHOOK_SECRET;

const { initDb, dbRun, dbAll } = await import('../server/db.js');
const { upsertCustomer, getCustomerStripeId } = await import('../server/services/stripe.js');
const { registerStripeRoutes } = await import('../server/routes/stripe.js');

const EMAIL = 'buyer@test.com';

async function completeSubscription(): Promise<number> {
  const app = Fastify();
  registerStripeRoutes(app);
  const res = await app.inject({
    method: 'POST', url: '/api/stripe/webhook',
    payload: { type: 'checkout.session.completed', data: { object: {
      id: 'cs_1', mode: 'subscription', subscription: 'sub_1', customer: 'cus_new',
      customer_details: { email: EMAIL }, metadata: {},
    } } },
  });
  await app.close();
  return res.statusCode;
}

const tiers = async () =>
  (await dbAll<{ plan_tier: string }>('SELECT plan_tier FROM stripe_subscriptions')).map(r => r.plan_tier);

beforeAll(async () => { await initDb(); });
beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  listLineItems.mockReset();
  for (const t of ['stripe_subscriptions', 'stripe_customers', 'funnel_events']) await dbRun(`DELETE FROM ${t}`);
});

describe('subscription checkouts in the Stripe webhook', () => {
  it('an unknown price saves no plan, keeps the customer mapping and adds no funnel row', async () => {
    await upsertCustomer(EMAIL, 'cus_gitviewer');
    listLineItems.mockResolvedValue({ data: [{ price: { id: 'price_other_product' } }] });
    expect(await completeSubscription()).toBe(200);
    expect(await tiers()).toEqual([]);
    expect(await getCustomerStripeId(EMAIL)).toBe('cus_gitviewer');
    expect(await dbAll('SELECT id FROM funnel_events')).toHaveLength(0);
  });

  it.each([['price_gv', 'git_viewer'], ['price_pro', 'pro']])('%s is saved as %s', async (price, tier) => {
    listLineItems.mockResolvedValue({ data: [{ price: { id: price } }] });
    expect(await completeSubscription()).toBe(200);
    expect(await tiers()).toEqual([tier]);
    expect(await getCustomerStripeId(EMAIL)).toBe('cus_new');
  });

  it('a failed price lookup returns 500 so Stripe retries, and saves nothing', async () => {
    listLineItems.mockRejectedValue(new Error('stripe down'));
    expect(await completeSubscription()).toBe(500);
    expect(await tiers()).toEqual([]);
  });
});
