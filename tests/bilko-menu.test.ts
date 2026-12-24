import { describe, expect, it } from 'vitest';
import {
  MENU_ITEMS,
  PRODUCT_PRICE_CEILING_CENTS,
  WALLET_TOPUP_CENTS,
  formatCents,
  menuItemById,
  menuPayload,
  parseMenuIntake,
} from '../shared/bilko-menu';
import { productPageSlug, webProductBySlug } from '../shared/web-products';

const item = (id: string) => menuItemById(id)!;

describe('bilko menu catalog', () => {
  it('holds the Agent Factory Kit and the hatch planner', () => {
    expect(MENU_ITEMS.map(i => [i.id, i.priceCents, i.kind])).toEqual([
      ['agent-factory-kit', 300, 'download'],
      ['hatch-planner', 300, 'download'],
    ]);
    expect(item('agent-factory-kit').downloadSlug).toBe('agent-factory-kit');
    expect(item('hatch-planner')).toMatchObject({ name: 'Printable Hatch Planner', downloadSlug: 'hatch-planner', intake: [] });
    expect([...WALLET_TOPUP_CENTS]).toEqual([300, 500, 1000]);
  });

  it('tells the buyer to sign in and download on the item\'s own thanks page', () => {
    for (const i of MENU_ITEMS) {
      const page = `https://bilko.run/projects/${productPageSlug(webProductBySlug(i.downloadSlug!)!)}/thanks/`;
      expect(i.whatYouGet).toMatch(/to download it, sign in/i);
      expect(i.whatYouGet).toContain(page);
      expect(i.whatYouGet.match(/https:\/\//g)).toHaveLength(1);
    }
  });

  it('respects the price ceiling and id format', () => {
    for (const i of MENU_ITEMS) expect(i.priceCents).toBeLessThanOrEqual(PRODUCT_PRICE_CEILING_CENTS);
    const ids = MENU_ITEMS.map(i => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
  });

  it('formats cents', () => {
    expect(formatCents(50)).toBe('$0.50');
    expect(formatCents(100)).toBe('$1');
    expect(formatCents(300)).toBe('$3');
    expect(formatCents(450)).toBe('$4.50');
  });

  it('builds the payload', () => {
    const p = menuPayload();
    expect(p.topups).toEqual([
      { cents: 300, price: '$3' },
      { cents: 500, price: '$5' },
      { cents: 1000, price: '$10' },
    ]);
    expect(p.items).toHaveLength(2);
    expect(p.items[0]).toMatchObject({ id: 'agent-factory-kit', price: '$3', priceCents: 300, kind: 'download' });
    expect(p.items[1]).toMatchObject({ id: 'hatch-planner', price: '$3', priceCents: 300, kind: 'download', intake: [] });
  });

  it('accepts valid intake and trims', () => {
    expect(parseMenuIntake(item('agent-factory-kit'), {})).toEqual({});
    const field = { key: 'q', label: 'Q', required: true, maxLength: 10, kind: 'text' as const };
    const fake = { ...item('agent-factory-kit'), intake: [field] };
    expect(parseMenuIntake(fake, { q: '  hi  ' })).toEqual({ q: 'hi' });
  });

  it('rejects bad intake', () => {
    expect(parseMenuIntake(item('agent-factory-kit'), { x: '1' })).toBeNull();
    const field = { key: 'q', label: 'Q', required: true, maxLength: 10, kind: 'text' as const };
    const fake = { ...item('agent-factory-kit'), intake: [field] };
    expect(parseMenuIntake(fake, {})).toBeNull();
    expect(parseMenuIntake(fake, { q: '   ' })).toBeNull();
    expect(parseMenuIntake(fake, { q: 'a'.repeat(11) })).toBeNull();
    expect(parseMenuIntake(fake, { q: 'x', extra: 'y' })).toBeNull();
  });
});
