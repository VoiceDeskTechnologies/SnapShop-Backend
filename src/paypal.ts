import { randomUUID } from 'node:crypto';

export interface PayPalConfig {
  clientId: string;
  clientSecret: string;
  partnerMerchantId: string;
  attributionId: string;
  apiBase: string;
  sdkBase: string;
}

export function getPayPalConfig(): PayPalConfig | null {
  const clientId = process.env.PAYPAL_CLIENT_ID?.trim();
  const clientSecret = process.env.PAYPAL_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  const sandbox = (process.env.PAYPAL_ENV ?? 'sandbox') !== 'live';
  return {
    clientId,
    clientSecret,
    partnerMerchantId: process.env.PAYPAL_PARTNER_MERCHANT_ID?.trim() ?? '',
    attributionId: process.env.PAYPAL_PARTNER_ATTRIBUTION_ID?.trim() ?? '',
    apiBase: sandbox ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com',
    sdkBase: sandbox ? 'https://www.sandbox.paypal.com/web-sdk/v6/core' : 'https://www.paypal.com/web-sdk/v6/core',
  };
}

let cachedToken: { value: string; expiresAt: number; clientId: string } | null = null;

export async function payPalAccessToken(config: PayPalConfig, clientToken = false): Promise<string> {
  if (!clientToken && cachedToken?.clientId === config.clientId && cachedToken.expiresAt > Date.now() + 30_000) return cachedToken.value;
  const form = new URLSearchParams({ grant_type: 'client_credentials' });
  if (clientToken) form.set('response_type', 'client_token');
  const response = await fetch(`${config.apiBase}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`,
      'content-type': 'application/x-www-form-urlencoded',
      ...(config.attributionId ? { 'paypal-partner-attribution-id': config.attributionId } : {}),
    },
    body: form,
  });
  const data = await response.json() as { access_token?: string; expires_in?: number; error_description?: string };
  if (!response.ok || !data.access_token) throw new Error(`PayPal authentication failed (${response.status})`);
  if (!clientToken) cachedToken = { value: data.access_token, expiresAt: Date.now() + Number(data.expires_in ?? 300) * 1000, clientId: config.clientId };
  return data.access_token;
}

export function payPalAuthAssertion(clientId: string, merchantId: string): string {
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${b64({ alg: 'none' })}.${b64({ iss: clientId, payer_id: merchantId })}.`;
}

export async function payPalRequest<T>(config: PayPalConfig, path: string, options: {
  method?: string; body?: unknown; merchantId?: string; requestId?: string; clientToken?: boolean;
} = {}): Promise<T> {
  const token = await payPalAccessToken(config, options.clientToken);
  const response = await fetch(`${config.apiBase}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      'content-type': 'application/json',
      ...(options.requestId ? { 'paypal-request-id': options.requestId } : {}),
      ...(config.attributionId ? { 'paypal-partner-attribution-id': config.attributionId } : {}),
      ...(options.merchantId ? { 'paypal-auth-assertion': payPalAuthAssertion(config.clientId, options.merchantId) } : {}),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const data = await response.json().catch(() => ({})) as T & { message?: string; name?: string };
  if (!response.ok) {
    const message = data.message ?? data.name ?? 'request_failed';
    throw new Error(`PayPal request failed (${response.status}): ${message}`);
  }
  return data;
}

export function payPalRequestId() { return randomUUID(); }
