import { describe, it, expect } from 'vitest';
import {
  parseExecutableBundle,
  ValueRefSchema,
  ExecutableBundleSchema,
  type ValueRef,
  type ExecutableBundle,
} from '../contracts/index.ts';
import { makeBundle } from './fixtures.ts';

describe('V2 Typed Contracts', () => {
  it('valueRef_roundTripsTypedScalars', () => {
    // 1. Literal scalar types must round-trip exactly without string coercion
    const emptyStringRef: ValueRef = { kind: 'literal', value: '' };
    const falseRef: ValueRef = { kind: 'literal', value: false };
    const zeroRef: ValueRef = { kind: 'literal', value: 0 };
    const nullRef: ValueRef = { kind: 'literal', value: null };

    expect(ValueRefSchema.parse(emptyStringRef)).toEqual({ kind: 'literal', value: '' });
    expect(ValueRefSchema.parse(falseRef)).toEqual({ kind: 'literal', value: false });
    expect(ValueRefSchema.parse(zeroRef)).toEqual({ kind: 'literal', value: 0 });
    expect(ValueRefSchema.parse(nullRef)).toEqual({ kind: 'literal', value: null });

    // Verify types are strictly preserved
    expect(typeof (ValueRefSchema.parse(emptyStringRef) as any).value).toBe('string');
    expect(typeof (ValueRefSchema.parse(falseRef) as any).value).toBe('boolean');
    expect(typeof (ValueRefSchema.parse(zeroRef) as any).value).toBe('number');
    expect((ValueRefSchema.parse(nullRef) as any).value).toBeNull();

    // 2. Parameter reference must not be equal to a literal matching the parameter name
    const paramRef: ValueRef = { kind: 'parameter', key: 'username' };
    const literalRef: ValueRef = { kind: 'literal', value: 'username' };

    expect(paramRef).not.toEqual(literalRef);
    expect(ValueRefSchema.parse(paramRef)).not.toEqual(ValueRefSchema.parse(literalRef));
  });

  it('bundle_rejectsTextActionUnknownKindAndWrongRevisionShape', () => {
    const validBundle = makeBundle();
    expect(parseExecutableBundle(validBundle)).toBeDefined();

    // 1. Rejects unknown operation kind
    const unknownKindBundle = {
      ...validBundle,
      cases: [
        {
          ...validBundle.cases[0],
          steps: [
            {
              id: 's1',
              kind: 'unknownSpecialAction', // illegal kind
            },
          ],
        },
      ],
    };
    expect(() => parseExecutableBundle(unknownKindBundle)).toThrow();

    // 2. Rejects request missing responseRef
    const missingResponseRefBundle = {
      ...validBundle,
      cases: [
        {
          ...validBundle.cases[0],
          steps: [
            {
              id: 's1',
              kind: 'request',
              method: 'POST',
              endpoint: { kind: 'literal', value: '/api/login' },
              // missing responseRef!
            },
          ],
        },
      ],
    };
    expect(() => parseExecutableBundle(missingResponseRefBundle)).toThrow();

    // 3. Rejects illegal channel (e.g. 'unit' or 'component')
    const illegalChannelBundle = {
      ...validBundle,
      cases: [
        {
          ...validBundle.cases[0],
          channel: 'unit', // only 'ui' | 'api' | 'mixed' allowed
        },
      ],
    };
    expect(() => parseExecutableBundle(illegalChannelBundle)).toThrow();

    // 4. Rejects free text action
    const freeTextActionBundle = {
      ...validBundle,
      cases: [
        {
          ...validBundle.cases[0],
          steps: [
            {
              id: 's1',
              action: 'Click the submit button then check user is logged in', // legacy / free-text
            },
          ],
        },
      ],
    };
    expect(() => parseExecutableBundle(freeTextActionBundle)).toThrow();
  });
});
