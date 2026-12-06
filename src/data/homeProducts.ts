// The live bilko.run products the home page leads with, one button each, plus
// the ordering helper that puts them ahead of frozen projects.
// No React/DOM imports so it stays unit-testable.

export interface HomeProduct { slug: string; name: string; line: string; href: string; cta: string; spa: boolean; track: string }

/** Never put a price, rate or checkout wording in these entries. */
export const NO_PRICE_RE = /\$|\d\s*\/\s*h|per hour|\bprice\b|\bpaid\b|\brate\b/i;

export const HOME_PRODUCTS: readonly HomeProduct[] = [
  { slug: 'session-manager', name: 'Session Manager', line: 'Free desktop cockpit for Claude Code', href: '/products/session-manager', cta: 'Try it free', spa: true, track: 'home-product-session-manager' },
  { slug: 'git-viewer', name: 'Git Viewer', line: 'Your public GitHub as a portfolio', href: '/projects/git-viewer/', cta: 'Make your portfolio', spa: false, track: 'home-product-git-viewer' },
  { slug: 'launch-kit', name: 'Launch Kit', line: 'Eight Claude skills to launch a product', href: '/projects/launch-kit/', cta: 'Get the kit', spa: false, track: 'home-product-launch-kit' },
  { slug: 'human-for-hire', name: 'Human For Hire', line: 'Talk through your AI project', href: '/book', cta: 'Want to chat? Book a free consultation.', spa: true, track: 'home-product-human-for-hire' },
];

export const HOME_PRODUCT_SLUGS: ReadonlySet<string> = new Set(HOME_PRODUCTS.map(p => p.slug));

/** Live product cards first (HOME_PRODUCTS order), then every other card in original order. */
export function orderForHome<T extends { slug: string }>(cards: readonly T[]): T[] {
  const rank = (slug: string) => HOME_PRODUCTS.findIndex(p => p.slug === slug);
  const live = cards.filter(c => HOME_PRODUCT_SLUGS.has(c.slug)).sort((a, b) => rank(a.slug) - rank(b.slug));
  return [...live, ...cards.filter(c => !HOME_PRODUCT_SLUGS.has(c.slug))];
}
