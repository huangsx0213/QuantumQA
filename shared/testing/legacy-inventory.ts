import type { TestStep } from '../contracts/index.ts';

export const KNOWN_UI_ACTIONS = new Set([
  'click',
  'dblclick',
  'hover',
  'fill',
  'type',
  'press',
  'check',
  'uncheck',
  'selectOption',
  'scroll',
  'navigate',
  'goto',
  'refresh',
  'goBack',
  'goForward',
  'close',
  'upload',
  'dragAndDrop',
  'assertVisible',
  'assertHidden',
  'assertInvisible',
  'assertAttribute',
  'assertEnabled',
  'assertDisabled',
  'assertChecked',
  'assertUnchecked',
  'assertText',
  'assertValue',
  'assertUrl',
  'assertTitle',
]);

export const KNOWN_WAIT_ACTIONS = new Set([
  'waitForTimeout',
  'waitForSelector',
  'waitForNavigation',
  'waitForLoadState',
]);

export type StepCategory = 'ui' | 'api' | 'module' | 'wait' | 'unknown';

export interface LegacyStepInventoryItem {
  id: string;
  action: string;
  isSupported: boolean;
  category: StepCategory;
  originalStep: TestStep;
  expected?: unknown;
  metadata?: Record<string, unknown>;
  unsupportedReasons?: string[];
}

export interface LegacyInventoryReport {
  totalSteps: number;
  supportedCount: number;
  unknownCount: number;
  items: LegacyStepInventoryItem[];
}

function categorizeAction(action: string): { category: StepCategory; isSupported: boolean; reason?: string } {
  const trimmed = action.trim();
  if (trimmed === 'runModule') {
    return { category: 'module', isSupported: true };
  }
  if (KNOWN_WAIT_ACTIONS.has(trimmed)) {
    return { category: 'wait', isSupported: true };
  }
  if (trimmed.startsWith('api')) {
    return { category: 'api', isSupported: true };
  }
  if (KNOWN_UI_ACTIONS.has(trimmed)) {
    return { category: 'ui', isSupported: true };
  }
  return {
    category: 'unknown',
    isSupported: false,
    reason: `Action "${action}" is not recognized in legacy action dictionary.`,
  };
}

export function buildLegacyInventory(steps: TestStep[]): LegacyInventoryReport {
  const items: LegacyStepInventoryItem[] = steps.map((step) => {
    const { category, isSupported, reason } = categorizeAction(step.action);

    // Extract expected value from assertions if available, or step.data
    let expected: unknown = undefined;
    if (step.assertions && step.assertions.length > 0) {
      expected = step.assertions[0].expectedValue;
    } else if (step.data) {
      expected = step.data;
    }

    const item: LegacyStepInventoryItem = {
      id: step.id,
      action: step.action,
      isSupported,
      category,
      originalStep: step,
      expected,
      metadata: step.metadata,
      unsupportedReasons: reason ? [reason] : undefined,
    };

    return item;
  });

  const supportedCount = items.filter((i) => i.isSupported).length;
  const unknownCount = items.length - supportedCount;

  return {
    totalSteps: items.length,
    supportedCount,
    unknownCount,
    items,
  };
}
