import { describe, expect, it } from 'vitest';
import { subscriptionEntitlements } from './billing-policy.ts';

describe('free unlimited usage', () => {
  it('grants unlimited usage to new and legacy accounts regardless of payment state', () => {
    for (const price of [null, 'price_1UaK4wKXXS5lMGdDjEn4Rtck', 'price_unknown']) {
      for (const status of [null, 'active', 'past_due', 'canceled', 'unpaid']) {
        expect(subscriptionEntitlements(price, status)).toEqual({
          plan: 'free',
          limits: { projects: null, scansPerProject: null },
          unlimited: true,
        });
      }
    }
  });
});
