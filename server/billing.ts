import { subscriptionEntitlements } from './billing-policy.ts';

type BillingUser = { id: string; email: string };

export class BillingError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function accountEntitlements(_userId: string) {
  return subscriptionEntitlements(null, null);
}

export async function billingSummary(user: BillingUser | null) {
  return {
    enabled: false,
    signedIn: Boolean(user),
    ...subscriptionEntitlements(null, null),
    status: null,
    periodEnd: null,
    cancelAt: null,
    canManage: false,
  };
}
