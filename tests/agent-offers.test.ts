import { describe, it, expect } from 'vitest';
import { AGENT_OFFERS, offerById, formatPrice } from '../shared/agent-offers';
import { WEB_PRODUCTS, webProductBySlug, productBilling, productPageSlug } from '../shared/web-products';
import { displayPriceCents } from '../server/routes/web-products';
import { WALLET_TOPUP_CENTS } from '../shared/bilko-menu';
import { entryForPriceType } from '../shared/product-catalog';
import { identityHits } from './identity-denylist';

describe('agent offers', () => {
  it('has the expected offers with unique kebab-case ids', () => {
    const ids = AGENT_OFFERS.map(o => o.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(ids).toEqual([
      'bilko-hour', 'launch-kit', 'agent-factory-kit', 'hatch-planner', 'git-viewer', 'pageroast-credits-7', 'pageroast-credit-1',
      'credits-3', 'credits-5', 'credits-10',
    ]);
  });

  it('uses https://bilko.run/buy/<id> for every buyUrl', () => {
    for (const o of AGENT_OFFERS) expect(o.buyUrl).toBe(`https://bilko.run/buy/${o.id}`);
  });

  it('web_product sources resolve and match displayPrice', () => {
    for (const o of AGENT_OFFERS) {
      if (o.source.kind !== 'web_product') continue;
      const p = webProductBySlug(o.source.slug, WEB_PRODUCTS);
      expect(p).toBeDefined();
      expect(o.amountCents).toBe(displayPriceCents(p!.displayPrice));
      expect(o.billing).toBe(productBilling(p!));
      // bilko-hour is the one product whose page is the host route /pricing.
      expect(o.pageUrl).toBe(
        o.id === 'bilko-hour' ? 'https://bilko.run/pricing' : `https://bilko.run/projects/${productPageSlug(p!)}/`,
      );
    }
  });

  it('price_catalog sources resolve and never use the retired session_manager type', () => {
    for (const o of AGENT_OFFERS) {
      if (o.source.kind !== 'price_catalog') continue;
      expect(o.source.priceType).not.toBe('session_manager');
      expect(entryForPriceType(o.source.priceType)).toBeDefined();
    }
  });

  it('formats prices and flags agent keys', () => {
    expect(formatPrice(offerById('launch-kit')!)).toBe('$9');
    expect(formatPrice(offerById('git-viewer')!)).toBe('$5/year');
    expect(formatPrice({ ...offerById('git-viewer')!, billing: 'month' })).toBe('$5/month');
    expect(formatPrice(offerById('pageroast-credit-1')!)).toBe('$1');
    expect(offerById('nope')).toBeUndefined();
    expect(offerById('pageroast-credits-7')!.agentKey).toBe(true);
    expect(offerById('git-viewer')!.whatYouGet).toMatch(/same email/i);
  });

  it('sells the hatch planner once for $3 from its page', () => {
    expect(offerById('hatch-planner')).toMatchObject({
      amountCents: 300,
      billing: 'one_time',
      pageUrl: 'https://bilko.run/projects/hatch-day/hatch-planner/',
      buyUrl: 'https://bilko.run/buy/hatch-planner',
      source: { kind: 'web_product', slug: 'hatch-planner' },
      agentKey: false,
    });
  });

  it('lists the agent factory kit with honest copy', () => {
    const o = offerById('agent-factory-kit')!;
    expect(o.source).toEqual({ kind: 'web_product', slug: 'agent-factory-kit' });
    expect(webProductBySlug('agent-factory-kit', WEB_PRODUCTS)).toBeDefined();
    expect(o.buyUrl).toBe('https://bilko.run/buy/agent-factory-kit');
    const text = JSON.stringify(o);
    expect(text).not.toMatch(/by anthropic|official/i);
    expect(text).not.toMatch(/guarantee/i);
  });

  it('never leaks the owner real name in offer text', () => {
    for (const o of AGENT_OFFERS) {
      expect(identityHits(JSON.stringify(o))).toEqual([]);
    }
  });

  it('generates top-up offers from bilko-menu', () => {
    for (const cents of WALLET_TOPUP_CENTS) {
      const o = offerById(`credits-${cents / 100}`)!;
      expect(o.source).toEqual({ kind: 'wallet_topup', cents });
      expect(o.amountCents).toBe(cents);
      expect(o.payWith).toBe('stripe');
      expect(o.agentKey).toBe(true);
      expect(o.pageUrl).toBe('https://bilko.run/pricing');
    }
    for (const o of AGENT_OFFERS) expect(o.payWith).toBe('stripe');
    expect(AGENT_OFFERS.map((o) => o.id)).toEqual([
      'bilko-hour', 'launch-kit', 'agent-factory-kit', 'hatch-planner', 'git-viewer', 'pageroast-credits-7', 'pageroast-credit-1',
      'credits-3', 'credits-5', 'credits-10',
    ]);
    expect(offerById('credits-5')!.summary).toBe('A $5 Bilko Credits wallet top-up, spent on bilko.run tools and downloads.');
    const topups = AGENT_OFFERS.filter((o) => o.id.startsWith('credits-'));
    expect(topups).toHaveLength(WALLET_TOPUP_CENTS.length);
    for (const o of topups) expect(o.summary).not.toMatch(/agent factory kit|hatch/i);
    expect(offerById('credits-5')!.whatYouGet).toBe('$5 of Bilko Credits and a bkk_ agent API key to spend them.');
    for (const id of ['ask-bilko', 'claude-md-review', 'prd-review', 'agent-postmortem', 'repo-audit', 'live-call']) expect(offerById(id)).toBeUndefined();
    expect(offerById('agent-factory-kit')!.whatYouGet).toMatch(/\$3 of Bilko Credits/);
  });
});
