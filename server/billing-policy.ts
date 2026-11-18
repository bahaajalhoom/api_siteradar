// Usage is free for every account, including accounts with older billing records.
export function subscriptionEntitlements(_price: string | null, _status: string | null) {
  return {
    plan: 'free' as const,
    limits: { projects: null, scansPerProject: null },
    unlimited: true,
  };
}
