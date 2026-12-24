import { describe, expect, it } from 'vitest';
import { menuItemPage } from '../src/lib/menu-item-page';

describe('menuItemPage', () => {
  it('sends each bought item to its own download page', () => {
    expect(menuItemPage('agent-factory-kit')).toBe('/projects/launch-kit/agent-factory-kit/thanks/');
    expect(menuItemPage('hatch-planner')).toBe('/projects/hatch-day/hatch-planner/thanks/');
  });

  it('falls back to /pricing for an unknown id', () => {
    expect(menuItemPage('nope')).toBe('/pricing');
    expect(menuItemPage('')).toBe('/pricing');
  });
});
