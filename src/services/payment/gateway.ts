import { config } from '../../common/config';
import { currentTraceId } from '../../common/trace';

// Client for the payment gateway (the simulator, in this repo). Every call
// has a timeout: the gateway is known to hang.

export interface GatewayOrder {
  orderId: string;
  merchantRef: string;
  status: 'created' | 'captured' | 'failed';
  txnId: string | null;
  amount: number;
}

async function call<T>(method: string, path: string, body?: unknown, timeoutMs = 5000): Promise<T> {
  const res = await fetch(`${config.simulatorUrl}/gateway${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-trace-id': currentTraceId() ?? '' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`gateway ${method} ${path} -> ${res.status}`);
  return (await res.json()) as T;
}

export const gateway = {
  createOrder: (merchantRef: string, customerRef: string, purpose: string, amount: number) =>
    call<GatewayOrder>('POST', '/orders', {
      merchantRef,
      customerRef,
      purpose,
      amount,
      callbackUrl: `${config.platformUrl}/api/payment/gateway/callback`,
    }),
  getOrder: (orderId: string) => call<GatewayOrder>('GET', `/orders/${orderId}`),
  findByMerchantRef: (merchantRef: string) =>
    call<GatewayOrder | null>('GET', `/orders?merchantRef=${encodeURIComponent(merchantRef)}`),
  refund: (idempotencyKey: string, orderId: string, amount: number) =>
    call<{ refundId: string; status: string }>('POST', '/refunds', { idempotencyKey, orderId, amount }),
};
