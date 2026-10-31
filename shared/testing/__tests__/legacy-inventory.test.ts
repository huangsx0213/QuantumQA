import { describe, it, expect } from 'vitest';
import type { TestStep } from '../../contracts/index.ts';
import { buildLegacyInventory } from '../legacy-inventory.ts';

describe('legacy inventory helper', () => {
  it('legacyInventory_preservesUnknownActionsAndAssertions', () => {
    const steps: TestStep[] = [
      {
        id: 'step-1',
        action: 'click',
        target: '#submit-btn',
        description: 'Click submit button',
        metadata: { source: 'user-recorded', note: 'primary button' },
        assertions: [
          {
            id: 'assert-1',
            source: 'UI_ELEMENT_VISIBLE',
            operator: 'EQUALS',
            expectedValue: 'true',
          },
        ],
      },
      {
        id: 'step-2',
        action: 'hoverAndDragCustomWidget', // unknown action
        target: '#widget',
        data: 'custom-payload',
        metadata: { legacyTag: 'experimental', priority: 99 },
        assertions: [
          {
            id: 'assert-2',
            source: 'UI_TEXT',
            operator: 'CONTAINS',
            expectedValue: 'Widget Active',
          },
        ],
      },
    ];

    const inventory = buildLegacyInventory(steps);

    expect(inventory.totalSteps).toBe(2);
    expect(inventory.items).toHaveLength(2);

    // First step is recognized/supported
    expect(inventory.items[0].id).toBe('step-1');
    expect(inventory.items[0].action).toBe('click');
    expect(inventory.items[0].isSupported).toBe(true);
    expect(inventory.items[0].originalStep).toEqual(steps[0]);
    expect(inventory.items[0].metadata).toEqual({ source: 'user-recorded', note: 'primary button' });

    // Second step is unknown, but MUST be preserved with original expected / metadata
    const unknownItem = inventory.items[1];
    expect(unknownItem.id).toBe('step-2');
    expect(unknownItem.action).toBe('hoverAndDragCustomWidget');
    expect(unknownItem.isSupported).toBe(false);
    expect(unknownItem.category).toBe('unknown');
    expect(unknownItem.originalStep).toEqual(steps[1]);
    expect(unknownItem.metadata).toEqual({ legacyTag: 'experimental', priority: 99 });
    expect(unknownItem.expected).toEqual('Widget Active');
    expect(unknownItem.unsupportedReasons).toBeDefined();
    expect(unknownItem.unsupportedReasons?.length).toBeGreaterThan(0);
  });
});
