import { type AnyWebhookEvent, AppFolio, isBatchEvent } from 'appfolio-sdk';
import { appfolio, mockAppFolio } from '@/lib/appfolio';

// Use a database table in a real app; this demo keeps delivery IDs in memory.
const seen = new Set<string>();

export async function POST(request: Request) {
  let event: AnyWebhookEvent;
  try {
    event = await appfolio.webhooks.verifyRequest(request); // the raw body, never re-serialized JSON
  } catch (error) {
    if (error instanceof AppFolio.WebhookVerificationError) {
      return Response.json({ error: error.reason }, { status: 401 });
    }
    throw error;
  }
  const deliveryId = isBatchEvent(event) ? event.batch_id : event.event_id;
  if (seen.has(deliveryId)) return Response.json({ ok: true, duplicate: true });
  seen.add(deliveryId);

  const ids = isBatchEvent(event) ? event.resource_ids : [event.resource_id];
  if (event.topic === 'vendors' && event.event_type !== 'destroy') {
    const vendors = await appfolio.vendors.list({ filters: { Id: ids, IncludeHidden: true } }).toArray();
    return Response.json({ ok: true, topic: event.topic, refreshed: vendors.length });
  }
  return Response.json({ ok: true, topic: event.topic, ignored: true });
}

/** Demo only (mock mode): returns a signed sample event you can POST back to this route. */
export async function GET() {
  if (!mockAppFolio) return Response.json({ error: 'Only available with the mock.' }, { status: 404 });
  const vendor = mockAppFolio.state.records('vendors')[0];
  const now = `${new Date().toISOString().slice(0, 19)}Z`;
  const signed = await mockAppFolio.signWebhook({
    client_id: 'mock',
    event_id: crypto.randomUUID(),
    topic: 'vendors',
    event_type: 'update',
    resource_id: vendor?.Id,
    event_timestamp: now,
    message_sent_at: now,
    database_id: 'mock-production',
  });
  return Response.json(signed);
}
