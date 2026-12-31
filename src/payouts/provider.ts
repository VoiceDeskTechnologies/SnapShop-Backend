export interface PayoutProviderCapabilities {
  provider: string | null;
  configured: boolean;
  onboarding: boolean;
  balances: boolean;
  payoutDestinations: boolean;
  destinationVerification: boolean;
  manualPayouts: boolean;
  scheduledPayouts: boolean;
  webhooks: boolean;
}

export interface PayoutProvider {
  readonly name: string;
  readonly capabilities: PayoutProviderCapabilities;
  getAvailableBalance(storeId: string, currency: string): Promise<bigint>;
  createPayout(input: { storeId: string; destinationId: string; amountCents: bigint; currency: string; idempotencyKey: string }): Promise<{ providerReference: string }>;
}

// No provider has approved or configured a KwikPages marketplace payout flow yet.
// Stripe/PayPal connections in this application belong to each merchant and are not KwikPay balances.
export function getSnapPaymentsPayoutProvider(): PayoutProvider | null {
  return null;
}

export const unavailablePayoutCapabilities: PayoutProviderCapabilities = {
  provider: null,
  configured: false,
  onboarding: false,
  balances: false,
  payoutDestinations: false,
  destinationVerification: false,
  manualPayouts: false,
  scheduledPayouts: false,
  webhooks: false,
};
