import { NextResponse } from 'next/server';
import { routeInStore, StoreIndexUnavailable } from '@/lib/engine';
import { getFloorplan } from '@/lib/floorplans';
import { RETAILERS } from '@/lib/retailers';
import { FALLBACK_ORIGIN } from '@/lib/stores';

/**
 * Full walking route inside one store. Returns the floorplan alongside it so the map
 * can render from a single response.
 *
 * The picks come back out of `routeInStore` rather than being looked up again here: a
 * second inventory call could be answered by a different source than the one the route
 * was planned against, and then the pin on the map and the price under it would be
 * describing two different shelves.
 */

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
/** Shop-index failover can take longer than a default platform cap. */
export const maxDuration = 30;

export async function POST(request: Request) {
  let body: {
    storeId?: string;
    productIds?: string[];
    origin?: { lat: number; lng: number };
    entranceId?: string;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Expected a JSON body.' }, { status: 400 });
  }

  if (!body.storeId || !Array.isArray(body.productIds) || !body.productIds.length) {
    return NextResponse.json({ error: 'storeId and productIds are required.' }, { status: 400 });
  }

  const origin =
    body.origin && Number.isFinite(body.origin.lat) && Number.isFinite(body.origin.lng)
      ? body.origin
      : FALLBACK_ORIGIN;

  let planned: Awaited<ReturnType<typeof routeInStore>>;
  try {
    planned = await routeInStore(origin, body.storeId, body.productIds.slice(0, 12), {
      entranceId: body.entranceId,
    });
  } catch (error) {
    if (error instanceof StoreIndexUnavailable) {
      return NextResponse.json({ error: error.message, source: error.source }, { status: 503 });
    }
    console.error('[route-plan]', error);
    return NextResponse.json({ error: 'Could not plan that walk.' }, { status: 500 });
  }

  if (!planned) {
    return NextResponse.json({ error: 'No route — nothing in stock at that store.' }, { status: 404 });
  }

  const { route, store, picks } = planned;
  const floorplan = getFloorplan(store.floorplanId);
  const retailer = RETAILERS[store.retailerId];

  return NextResponse.json({
    route,
    store,
    retailer,
    floorplan,
    // Where each item sits, so the map can pin it and the list can label it.
    picks: picks.map(({ product, inventory }) => ({
      productId: product.id,
      name: product.name,
      emoji: product.emoji,
      aisle: inventory.aisle,
      side: inventory.side,
      shelf: inventory.shelf,
      priceCents: inventory.priceCents,
      quantity: inventory.quantity,
      /** The map renders a modelled aisle differently from a real one. */
      aisleIsReal: inventory.aisleIsReal,
      source: inventory.source,
    })),
    entrances: floorplan.entrances,
  });
}
