import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DetailsStep, AskTimeStep } from '../src/pages/BookingSteps';

const noop = () => {};
const pv = { wd: 'Tue', mon: 'Nov', day: '3', dateLong: 'Tuesday, November 3', time: '6:30 PM', timeEnd: '7:30 PM', tzAbbr: 'PST', tomorrow: false };
const NAMES = ['hire-pick-slot', 'hire-continue', 'hire-book-free-hour', 'hire-ask-time-open', 'hire-ask-time-send'];

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

function trackValues(src: string): string[] {
  return [...src.matchAll(/data-track="([^"]+)"/g)].map((m) => m[1]);
}

/** Markup inside the first element carrying data-track-redact. */
function redactedRegion(html: string): string {
  const i = html.indexOf('data-track-redact');
  expect(i).toBeGreaterThan(-1);
  return html.slice(i);
}

describe('booking page data-track', () => {
  it('DetailsStep submit is named and inside a redact wrapper', () => {
    const html = renderToStaticMarkup(createElement(DetailsStep, {
      pv, email: '', setEmail: noop, topic: '', setTopic: noop, tags: [], toggleTag: noop,
      website: '', setWebsite: noop, busy: false, msg: null, onChange: noop, onSubmit: noop,
    }));
    expect(redactedRegion(html)).toMatch(/<button[^>]*data-track="hire-book-free-hour"/);
    expect(html).not.toMatch(/<form[^>]*\sdata-track="/);
  });

  it('AskTimeStep send is named and inside a redact wrapper', () => {
    const html = renderToStaticMarkup(createElement(AskTimeStep, {
      email: '', setEmail: noop, when: '', setWhen: noop, topic: '', setTopic: noop,
      website: '', setWebsite: noop, busy: false, msg: null, sent: false, onSubmit: noop, onBack: noop,
    }));
    expect(redactedRegion(html)).toMatch(/<button[^>]*data-track="hire-ask-time-send"/);
    expect(html).not.toMatch(/<form[^>]*\sdata-track="/);
  });

  it('BookingPage buttons carry their data-track values', () => {
    const vals = trackValues(readFileSync('src/pages/BookingPage.tsx', 'utf8'));
    expect(vals).toEqual(expect.arrayContaining(['hire-pick-slot', 'hire-continue', 'hire-ask-time-open']));
  });

  it('each hire-* name is used once and only in the booking files', () => {
    const counts = new Map<string, string[]>();
    for (const f of walk('src').filter((p) => /\.(tsx?|jsx?)$/.test(p))) {
      for (const v of trackValues(readFileSync(f, 'utf8'))) {
        if (NAMES.includes(v)) counts.set(v, [...(counts.get(v) ?? []), f]);
      }
    }
    for (const n of NAMES) {
      const files = counts.get(n) ?? [];
      expect(files, n).toHaveLength(1);
      expect(files[0], n).toMatch(/src\/pages\/Booking(Page|Steps)\.tsx$/);
    }
  });
});
