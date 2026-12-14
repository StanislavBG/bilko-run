/**
 * Guards the Session Manager positioning: **the app and the Field Manual are
 * free and are never priced or sold.** The page may link to one separate paid
 * offer, the Agent Factory Kit (kitOffer.ts), whose checkout lives on the kit's
 * own page; its price is the only figure besides the app's $0.
 *
 * Deliberate positioning change (owner decision, 2026-09-25). Until then the
 * app was free and the $19.99 `session_manager` checkout sold the Field Manual,
 * and this file pinned that split (a Clerk-gated buy button on the landing
 * page, "the manual is the strategy guide", "never gated to sell the book").
 * From Field Manual 2.0.1 on, every chapter and download is free and nothing on
 * the page is for sale. What still must never happen:
 *
 * - the page reading as if the APP costs money, or will later ("free while
 *   we're in alpha", a struck-through price);
 * - a checkout creeping back onto the page;
 * - advertising surfaces the app doesn't ship, or a platform it has no
 *   installer for (the price tag links the Mac .dmg and Windows .exe release
 *   assets, the .exe gated by `windowsAvailable`; everything else sits behind
 *   "All releases").
 *
 * These are deliberately source-text assertions rather than DOM tests: the
 * claim being protected is editorial, and this repo has no renderer harness for
 * the marketing pages. tests/session-manager-landing.test.ts covers the page's
 * data and pure logic; e2e/session-manager-landing.spec.ts the rendered page.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { resolve } from 'path';
import { COPY } from '../src/pages/session-manager-landing/copy.js';
import { KIT_OFFER } from '../src/pages/session-manager-landing/kitOffer.js';
import { offerById } from '../shared/agent-offers.js';
import { formatCents } from '../shared/bilko-menu.js';

const ROOT = resolve(__dirname, '..');
const read = (p: string) => readFileSync(resolve(ROOT, p), 'utf-8');

/**
 * Source with comments stripped and whitespace flattened.
 *
 * Both matter for copy assertions: a sentence that Prettier wrapped across two
 * JSX lines is still one sentence on screen, and a comment EXPLAINING why some
 * retired feature was deleted must not itself trip the "don't advertise it"
 * check. Line comments are only stripped when `//` isn't part of a URL.
 */
const stripComments = (src: string) =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
const prose = (src: string) => stripComments(src).replace(/\s+/g, ' ');

const MARKETING_PAGE = 'src/pages/session-manager-landing/SessionManagerPage.tsx';
const LANDING_DIR = 'src/pages/session-manager-landing';
const LANDING_CSS = 'src/styles/session-manager-landing.css';
const MANUAL_PAGE = 'src/pages/session-manager-landing/ManualPage.tsx';
const PROJECTS_JSON = 'src/data/standalone-projects.json';
const PACKAGES_REGISTRY = 'src/data/packages.ts';
const PROJECTS_PAGE = 'src/pages/ProjectsPage.tsx';

/** Every source file the landing page renders from: page, copy, components, hooks. */
const PAGE_FILES = [
  MARKETING_PAGE,
  ...readdirSync(resolve(ROOT, LANDING_DIR))
    .filter(f => /\.(ts|tsx)$/.test(f))
    .map(f => `${LANDING_DIR}/${f}`)
    .filter(f => f !== MARKETING_PAGE && f !== MANUAL_PAGE),
];
const pageProse = () => PAGE_FILES.map(f => prose(read(f))).join(' \n ');

/** The session-manager entry of a registry file, comments stripped. */
function registryEntry(file: string): string {
  if (file.endsWith('.json')) {
    const entry = (JSON.parse(read(file)) as { slug: string }[]).find(p => p.slug === 'session-manager');
    expect(entry, `${file} has no session-manager entry`).toBeDefined();
    return JSON.stringify(entry);
  }
  const src = stripComments(read(file));
  const idx = src.indexOf("slug: 'session-manager'");
  expect(idx, `${file} has no session-manager entry`).toBeGreaterThan(-1);
  return src.slice(idx, idx + 1200);
}

/**
 * Like registryEntry, but with listing.avoidClaims removed for the JSON registry.
 * avoidClaims holds negated claims ("must not say X"), so money words there are expected.
 */
function registryEntryPositiveClaims(file: string): string {
  if (!file.endsWith('.json')) return registryEntry(file);
  const entry = (JSON.parse(read(file)) as { slug: string; listing?: Record<string, unknown> }[]).find(
    p => p.slug === 'session-manager',
  );
  expect(entry, `${file} has no session-manager entry`).toBeDefined();
  const copy = structuredClone(entry!);
  delete copy.listing?.avoidClaims;
  return JSON.stringify(copy);
}

describe('open-core positioning: the app is free and stays free, and so is the manual', () => {
  it('the landing page is split across the page file and its component folder', () => {
    // If the folder moves, every assertion below would silently read nothing.
    expect(PAGE_FILES.length).toBeGreaterThan(4);
    expect(PAGE_FILES).toContain(`${LANDING_DIR}/copy.ts`);
    expect(PAGE_FILES).toContain(`${LANDING_DIR}/AccountChip.tsx`);
  });

  it('says the app is free, and stays free', () => {
    expect(COPY.priceTag.kicker).toBe('THE APP');
    expect(COPY.priceTag.price).toBe('$0');
    expect(COPY.priceTag.line).toBe('free, and stays free.');
    expect(COPY.endCard.body).toMatch(/free, and it stays free\./);
    expect(pageProse()).toContain('free, and stays free.');
  });

  it('the price tag offers installer downloads from the latest GitHub release', () => {
    const base = 'https://github.com/StanislavBG/claude-code-session-manager/releases/latest';
    const dl = COPY.priceTag.downloads;
    expect(dl.mac.href).toBe(`${base}/download/Session-Manager-mac-arm64.dmg`);
    expect(dl.macIntel.href).toBe(`${base}/download/Session-Manager-mac-x64.dmg`);
    expect(dl.windows.href).toBe(`${base}/download/Session-Manager-win-x64.exe`);
    expect(dl.allReleases.href).toBe(base);
  });

  it('links the Windows installer now that the .exe ships, keeping the coming-soon fallback', () => {
    const win = COPY.priceTag.downloads.windows;
    // Session-Manager-win-x64.exe is on the latest GitHub release.
    expect(win.windowsAvailable).toBe(true);
    expect(win.href).toMatch(/\/releases\/latest\/download\/Session-Manager-win-x64\.exe$/);
    expect(win.label).toBe('Download for Windows');
    expect(win.comingSoonLabel).toBe('Windows — coming soon');
    expect(COPY.priceTag.platformsWindowsSoon).toBe('MAC · WINDOWS SOON');
    expect(COPY.priceTag.platforms).toBe('MAC · WINDOWS');
    // The flag-off branch is an inert, aria-disabled <span> with no href.
    const dl = prose(read(`${LANDING_DIR}/Downloads.tsx`));
    const soon = dl.match(/if \(!windowsAvailable\) \{([\s\S]*?)\}\s*return/);
    expect(soon, 'Downloads.tsx has no flag-off branch').not.toBeNull();
    expect(soon![1]).toMatch(/<span className=\{`smlp-dl smlp-dl--soon/);
    expect(soon![1]).toContain('aria-disabled="true"');
    expect(soon![1]).toContain('dl.windows.comingSoonLabel');
    expect(soon![1]).not.toContain('href');
    expect(soon![1]).not.toContain('<a');
    // The platforms line and its aria twin follow the same flag.
    expect(prose(read(MARKETING_PAGE))).toContain('windowsAvailable ? tag.platforms : tag.platformsWindowsSoon');
    expect(prose(read(MARKETING_PAGE))).toContain('windowsAvailable ? tag.aria.platforms : tag.aria.platformsWindowsSoon');
  });

  it('the price tag offers Mac + Windows downloads AND the npx one-liner; the film end card offers downloads only', () => {
    const page = prose(read(MARKETING_PAGE));
    for (const token of ['<MacDownload', '<WindowsDownload', '<CopyButton', 'useCopyInstall', 'tag.command']) {
      expect(page, token).toContain(token);
    }
    expect(COPY.priceTag.command).toBe('npx claude-code-session-manager@latest');
    const film = prose(read(`${LANDING_DIR}/FilmDialog.tsx`));
    expect(film).toContain('<MacDownload');
    expect(film).toContain('<WindowsDownload');
    expect(film).not.toMatch(/npx|CopyButton|useCopyInstall|commandPrompt/);
  });

  it('never prices the app or implies it will cost money later', () => {
    const text = pageProse();
    // Every landing file quotes only the app's $0; kitOffer.ts may also quote the kit price.
    const KIT_FILE = `${LANDING_DIR}/kitOffer.ts`;
    expect(PAGE_FILES).toContain(KIT_FILE);
    const amountRe = /\$\s?\d[\d.,]*/g;
    let sawZero = false;
    for (const f of PAGE_FILES) {
      const allowed = f === KIT_FILE ? ['$0', KIT_OFFER.price] : ['$0'];
      for (const amount of prose(read(f)).match(amountRe) ?? []) {
        expect(allowed, `${f} quotes a price: ${amount}`).toContain(amount);
        if (amount === '$0') sawZero = true;
      }
    }
    expect(sawZero).toBe(true);
    expect(KIT_OFFER.price).toBe('$3');
    for (const banned of [
      '$19.99',
      'PRICE_LABEL',
      "while we're in alpha",
      'while we’re in alpha',
      'Free for the whole alpha',
      'one time',
      'trial',
    ]) {
      expect(text, `page says "${banned}"`).not.toContain(banned);
    }
    // A struck-through price reads as "this used to cost money / will again".
    expect(prose(read(LANDING_CSS))).not.toContain('line-through');
    expect(text).not.toContain('line-through');
  });

  it('links the Agent Factory Kit page with tracking params, priced from agent-offers', () => {
    const url = new URL(KIT_OFFER.href, 'https://bilko.run');
    expect(url.pathname).toBe('/projects/launch-kit/agent-factory-kit/');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ref: 'session-manager-page',
      utm_source: 'bilko-run',
      utm_medium: 'product-page',
      utm_campaign: 'agent-factory-kit',
    });
    expect(KIT_OFFER.href).not.toMatch(/\/buy\/|checkout/i);
    const offer = offerById('agent-factory-kit');
    expect(offer).toBeDefined();
    expect(KIT_OFFER.price).toBe(formatCents(offer!.amountCents));
    const page = prose(read(MARKETING_PAGE));
    expect(page).toMatch(/<a href=\{KIT_OFFER\.href\} data-track="sm-hero-kit">/);
  });

  it('the manual is free: no checkout, no buy UI, no manual price on the page', () => {
    // The header's tip jar ("Buy me a coffee") is a tip link, not a manual checkout.
    const text = pageProse().replaceAll(COPY.header.coffeeLink, '');
    for (const banned of [
      'startSessionManagerCheckout',
      'sessionManagerCheckout',
      'create-checkout-session',
      'MANUAL_PRICE_LABEL',
      'priceLabel',
      'Buy',
      'Purchase',
      'Get the manual',
      'Already bought',
      'Sign in to buy',
    ]) {
      expect(text, `page still carries "${banned}"`).not.toContain(banned);
    }
    // Every "free" claim about the manual is backed by copy that says so.
    expect(COPY.header.manualLink).toMatch(/free/);
    expect(COPY.partsBin.aside.link).toMatch(/free/);
  });

  it('signs visitors in only through the account chip, never to gate a checkout', () => {
    // SignInButton now opens Clerk's modal from the header chip and nothing
    // else. It must never wrap a buy/checkout control again.
    const withSignIn = PAGE_FILES.filter(f => stripComments(read(f)).includes('SignInButton'));
    expect(withSignIn).toEqual([`${LANDING_DIR}/AccountChip.tsx`]);
    const chip = prose(read(`${LANDING_DIR}/AccountChip.tsx`));
    expect(chip).not.toMatch(/checkout|Checkout|stripe|Stripe/);
    // Only the chip and the sign-in-for-updates prompt (owner decision
    // 2026-10-20) touch Clerk, so a Clerk outage can't blank the page.
    const clerkImporters = PAGE_FILES.filter(f => read(f).includes('@clerk/clerk-react'));
    expect(clerkImporters.sort()).toEqual([`${LANDING_DIR}/AccountChip.tsx`, `${LANDING_DIR}/SignInPrompt.tsx`]);
    const prompt = stripComments(read(`${LANDING_DIR}/SignInPrompt.tsx`));
    expect(prompt).not.toMatch(/checkout|Checkout|stripe|Stripe/);
    expect(prompt).toMatch(/<QuietBoundary[^>]*>\s*<Prompt\b/);
  });

  it('keeps every Clerk hook inside a quiet boundary, so a Clerk failure hides only the chip', () => {
    // Nothing but the chip may call Clerk hooks; usePageView is gone entirely.
    const withPageView = PAGE_FILES.filter(f => stripComments(read(f)).includes('usePageView'));
    expect(withPageView).toEqual([]);
    const page = stripComments(read(MARKETING_PAGE));
    for (const hook of ['useUser', 'useAuth', 'useClerk', 'useSession', 'usePageView']) {
      expect(page, `SessionManagerPage.tsx calls ${hook}`).not.toMatch(new RegExp(`\\b${hook}\\s*\\(`));
    }
    const chip = stripComments(read(`${LANDING_DIR}/AccountChip.tsx`));
    expect(chip).toMatch(/<QuietBoundary[^>]*>\s*<Chip\b/);
    expect(chip).toMatch(/getDerivedStateFromError[\s\S]*?failed: true/);
    expect(chip).toMatch(/this\.state\.failed \? null/);
  });

  it('identity comes from the signed-in account, never a typed or hard-coded email', () => {
    const text = pageProse();
    expect(text).not.toMatch(/type="email"/);
    expect(prose(read(`${LANDING_DIR}/AccountChip.tsx`))).toContain('primaryEmailAddress');
    // The design mock's default `account` prop was a real personal address.
    expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[a-z]{2,}/i);
  });

  it('claims only the platforms there is an installer for', () => {
    // Mac (.dmg) and Windows (.exe) installers ship on the GitHub release.
    // Linux builds are reachable through the "All releases" link only.
    expect(COPY.priceTag.downloads.windows.windowsAvailable).toBe(true);
    expect(COPY.priceTag.platforms).toBe('MAC · WINDOWS');
    expect(COPY.priceTag.aria.platforms).toBe('Runs on macOS and Windows');
    expect(COPY.priceTag.platformsWindowsSoon).toBe('MAC · WINDOWS SOON');
    expect(COPY.priceTag.aria.platformsWindowsSoon).toBe('Runs on macOS; Windows coming soon');
  });

  it('does not advertise surfaces the app no longer ships', () => {
    // The feature list once drifted into listing Browser and Web Remote (both
    // retired from the desktop app) plus a "Subagents · Hive" screen that never
    // existed — a visitor could click a pill and read about something they'd
    // never find after installing.
    const text = pageProse();
    for (const retired of ['Web Remote', 'Subagents', 'Hive', 'embedded browser']) {
      expect(text, `landing page still advertises "${retired}"`).not.toContain(retired);
    }
  });

  it('the /projects hub card does not advertise retired or missing features either', () => {
    // The hub card text now comes from the registry `listing` block in
    // standalone-projects.json. The hub's Session Manager row carried a drawer story (diffs, bookmarks, a
    // timeline) that the app never shipped. The row's "Web Remote →" link stays:
    // the relay and its paired-phone bundle at /projects/session-manager/ are
    // live by owner decision (session-manager CLAUDE.md: "The bilko.run relay
    // stays live — do NOT delete … the product-page copy").
    const hub = read(PROJECTS_PAGE);
    expect(hub).toContain('href="/projects/session-manager/"');
    const parsed = JSON.parse(read(PROJECTS_JSON));
    const projects: Array<{ slug: string; listing?: unknown }> = Array.isArray(parsed) ? parsed : parsed.projects;
    const listing = projects.find(p => p.slug === 'session-manager')?.listing;
    expect(listing, 'standalone-projects.json session-manager entry has no listing').toBeTruthy();
    const entry = JSON.stringify(listing);
    for (const claim of ['Web Remote', 'terminal cockpit', 'diffs', 'Bookmarks', 'bookmarks', 'timeline', 'sessions tracked']) {
      expect(entry, `hub card claims "${claim}"`).not.toContain(claim);
    }
    expect(entry).toMatch(/free/i);
  });

  it('does not repeat the mock claims the app cannot back up', () => {
    const text = pageProse();
    for (const claim of [
      'Nothing gets uploaded',
      'nothing leaves',
      'Runs entirely on your machine',
      'All on your own laptop',
      'contradict',
      'Search every session',
      'Export a transcript',
      'Rename a tag',
      'between versions',
      '17 chapters',
      'Switch any skill',
      'flip skills and servers on or off',
      "you're off",
    ]) {
      expect(text, `landing page claims "${claim}"`).not.toContain(claim);
    }
  });

  it('the manual page repeats that the app itself is free', () => {
    const src = read(MANUAL_PAGE);
    expect(src).toMatch(/The app itself is free/i);
    // Install guidance points beginners at the product page's installer buttons — no terminal.
    expect(src).toContain('href="/products/session-manager"');
    expect(src).toMatch(/no terminal needed/i);
    expect(src).not.toContain('npx claude-code-session-manager');
  });

  it('the manual page sells nothing: no checkout, no price, no lock, no sign-in to read', () => {
    // The reader was the last place the manual was sold. It must never grow a
    // buy button, a price, a lock marker or an entitlement gate again.
    const text = prose(read(MANUAL_PAGE));
    for (const banned of [
      'startSessionManagerCheckout',
      'sessionManagerCheckout',
      'create-checkout-session',
      'MANUAL_PRICE_LABEL',
      'priceLabel',
      '$19.99',
      'Buy',
      'Purchase',
      'Unlock',
      'Sign in to',
      'SignInButton',
      '🔒',
      'entitled',
    ]) {
      expect(text, `ManualPage.tsx still carries "${banned}"`).not.toContain(banned);
    }
    expect(text).not.toMatch(/\$\s?\d/);
    // The downloads are plain links that render for everyone.
    expect(text).toMatch(/href=\{manualDownloadUrl\(a\.id\)\}/);
  });

  it('both project registries describe the app as free', () => {
    for (const file of [PROJECTS_JSON, PACKAGES_REGISTRY]) {
      expect(registryEntry(file), `${file} must call the app free`).toMatch(/free/i);
    }
  });

  it('the registry card never implies the app or the manual costs money', () => {
    for (const file of [PROJECTS_JSON, PACKAGES_REGISTRY]) {
      const entry = registryEntryPositiveClaims(file);
      expect(entry, `${file} still calls the manual paid`).not.toMatch(/paid|\$\d|sold separately/i);
    }
  });

  it('the hub card offers no terminal install command for the app (installers only)', () => {
    expect(registryEntry(PACKAGES_REGISTRY)).not.toMatch(/install:\s*'/);
  });

  it('the registry card does not advertise retired surfaces', () => {
    const entry = registryEntry(PROJECTS_JSON);
    for (const retired of ['Web Remote', 'web remote', 'Subagents', 'Hive', 'hive', 'Browser', 'browser']) {
      expect(entry, `standalone-projects.json session-manager card still advertises "${retired}"`).not.toContain(retired);
    }
  });

  it('the registry description does not claim a stale tab count', () => {
    // The app's nav has 19 destinations, 11 of them in the Configure group
    // (session-manager src/renderer/lib/navGroups.ts). "17 config tabs"
    // shipped for months, then "25+ config tabs"; neither was ever true.
    const registry = read(PACKAGES_REGISTRY);
    expect(registry).not.toMatch(/17 config tabs|25\+ config/);
    expect(registry).toContain('terminal + 11 config screens');
  });
});
