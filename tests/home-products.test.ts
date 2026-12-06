import { describe, it, expect } from 'vitest';
import { HOME_PRODUCTS, NO_PRICE_RE, orderForHome } from '../src/data/homeProducts.js';
import { PUBLIC_CARDS } from '../src/data/projectsView.js';

const LIVE = ['session-manager', 'git-viewer', 'launch-kit', 'human-for-hire'];

describe('HOME_PRODUCTS', () => {
  it('lists the 4 live products with exact names, links and buttons', () => {
    expect(HOME_PRODUCTS.map(p => [p.slug, p.name, p.href, p.cta, p.spa, p.track])).toEqual([
      ['session-manager', 'Session Manager', '/products/session-manager', 'Try it free', true, 'home-product-session-manager'],
      ['git-viewer', 'Git Viewer', '/projects/git-viewer/', 'Make your portfolio', false, 'home-product-git-viewer'],
      ['launch-kit', 'Launch Kit', '/projects/launch-kit/', 'Get the kit', false, 'home-product-launch-kit'],
      ['human-for-hire', 'Human For Hire', '/book', 'Want to chat? Book a free consultation.', true, 'home-product-human-for-hire'],
    ]);
  });
  it('names match the registry cards', () => {
    for (const p of HOME_PRODUCTS) expect(PUBLIC_CARDS.find(c => c.slug === p.slug)?.name).toBe(p.name);
  });
  it('lines are one short sentence and nothing mentions a price', () => {
    for (const p of HOME_PRODUCTS) {
      expect(p.line.length).toBeLessThanOrEqual(60);
      expect(p.line).not.toMatch(/[.!?]\s+\S/);
      for (const s of [p.name, p.line, p.cta]) expect(s).not.toMatch(NO_PRICE_RE);
    }
    expect('$40/h').toMatch(NO_PRICE_RE);
  });
});

describe('orderForHome', () => {
  it('handles an empty list', () => {
    expect(orderForHome([])).toEqual([]);
  });
  it('handles missing live slugs and keeps others in order', () => {
    const input = [{ slug: 'a' }, { slug: 'launch-kit' }, { slug: 'b' }, { slug: 'session-manager' }];
    const out = orderForHome(input);
    expect(out.map(c => c.slug)).toEqual(['session-manager', 'launch-kit', 'a', 'b']);
    expect(out).not.toBe(input);
    expect(input.map(c => c.slug)).toEqual(['a', 'launch-kit', 'b', 'session-manager']);
  });
  it('puts frozen projects after the live ones in the real cards', () => {
    const out = orderForHome(PUBLIC_CARDS).map(c => c.slug);
    expect(out).toHaveLength(PUBLIC_CARDS.length);
    expect(new Set(out).size).toBe(out.length);
    expect(out.slice(0, 4)).toEqual(LIVE);
    for (const s of ['academy', 'escape-velocity', 'family-frame', 'game-academy', 'outdoor-hours']) {
      expect(out.indexOf(s)).toBeGreaterThan(3);
    }
  });
});
