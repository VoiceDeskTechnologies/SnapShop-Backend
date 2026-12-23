import type { Transaction } from 'kysely';
import type { Database } from './db/types.js';

export async function decrementInventory(trx: Transaction<Database>, storeId: string, lines: { variantId: string; quantity: number }[]) {
  const requested = new Map<string, number>();
  for (const line of lines) requested.set(line.variantId, (requested.get(line.variantId) ?? 0) + line.quantity);
  if (!requested.size) return true;
  const variants = [...requested.keys()];
  const levels = await trx.selectFrom('inventory_levels as il').innerJoin('locations as l', (join) => join.onRef('l.id', '=', 'il.location_id').onRef('l.store_id', '=', 'il.store_id'))
    .select(['il.variant_id', 'il.location_id', 'il.available']).where('il.store_id', '=', storeId).where('il.variant_id', 'in', variants).orderBy('il.variant_id').orderBy('l.is_default', 'desc').orderBy('il.location_id').forUpdate().execute();
  const byVariant = new Map<string, typeof levels>();
  for (const level of levels) byVariant.set(level.variant_id, [...(byVariant.get(level.variant_id) ?? []), level]);
  const changes: { variantId: string; locationId: string; available: number }[] = [];
  for (const [variantId, quantity] of requested) {
    const buckets = byVariant.get(variantId) ?? [];
    if (buckets.reduce((sum, bucket) => sum + bucket.available, 0) < quantity) return false;
    let remaining = quantity;
    for (const bucket of buckets) {
      if (!remaining) break;
      const taken = Math.min(remaining, bucket.available);
      if (taken > 0) changes.push({ variantId, locationId: bucket.location_id, available: bucket.available - taken });
      remaining -= taken;
    }
  }
  for (const change of changes) await trx.updateTable('inventory_levels').set({ available: change.available, updated_at: new Date() }).where('store_id', '=', storeId).where('variant_id', '=', change.variantId).where('location_id', '=', change.locationId).execute();
  return true;
}
