import db from "../db.server";

/**
 * Reserva de despacho: evita que un pedido termine con DOS couriers en Uber.
 *
 * El problema: llamar a Uber tarda segundos. Si mientras tanto llega otra petición
 * para el mismo pedido (Shopify reenvía el webhook orders/paid porque no le
 * respondimos en 5 s, o la tienda aprieta "Enviar con Uber" desde una pestaña
 * vieja), esa segunda petición no veía nada en la DB y volvía a pedirle un
 * courier a Uber. El índice único (shop, orderId) frenaba el registro doble en la
 * DB, pero el segundo envío en Uber ya estaba creado y cobrado.
 *
 * La solución: guardar el delivery en estado "creating" ANTES de llamar a Uber.
 * El índice único hace que solo una petición pueda reservar el pedido; las demás
 * reciben null y no llaman a Uber.
 */

export const CREATING = "creating";

// Una reserva que sigue en "creating" después de esto quedó a medias (ej. el
// servidor se reinició mientras esperaba a Uber). Las llamadas a Uber cortan a
// los 10 s, así que 2 min es holgado.
export const STALE_CREATING_MS = 2 * 60_000;

export const STALE_CREATING_REASON =
  "El envío quedó a medias: Fium no alcanzó a confirmar con Uber Direct. Revisa en tu panel de Uber si se creó antes de despacharlo de nuevo.";

export const UNCERTAIN_CREATION_REASON =
  "Uber Direct no respondió a tiempo, así que no sabemos si el envío se creó. Revisa en tu panel de Uber antes de despacharlo de nuevo.";

export type DispatchBase = {
  shop: string;
  orderId: string;
  orderNumber: string;
  customerName: string;
  customerAddress: string;
  customerComuna: string;
};

/** previous: qué había antes de reservar, para poder deshacer la reserva tal cual. */
export type DispatchClaim = { id: string; previous: "none" | "failed" | "canceled" };

// Estados desde los que se puede volver a despachar un pedido.
const RETAKEABLE = ["failed", "canceled"] as const;

function isUniqueViolation(e: unknown): boolean {
  return (e as { code?: string })?.code === "P2002";
}

/**
 * Reserva el pedido para despacharlo. Devuelve null si ya está despachado o otra
 * petición lo está despachando en este momento: en ese caso NO hay que llamar a Uber.
 *
 * retakeFailed: el despacho manual puede reintentar un pedido cuyo envío anterior
 * falló o que la tienda canceló; el webhook no (eso lo resuelve la tienda a mano).
 */
export async function claimDispatch(
  base: DispatchBase,
  opts: { retakeFailed: boolean }
): Promise<DispatchClaim | null> {
  try {
    const row = await db.delivery.create({ data: { ...base, status: CREATING } });
    return { id: row.id, previous: "none" };
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
  }

  if (!opts.retakeFailed) return null;

  const current = await db.delivery.findUnique({
    where: { shop_orderId: { shop: base.shop, orderId: base.orderId } },
    select: { id: true, status: true },
  });
  const previous = RETAKEABLE.find((s) => s === current?.status);
  if (!current || !previous) return null;
  // Atómico: si dos peticiones intentan retomar el mismo pedido, solo una cambia la fila.
  const taken = await db.delivery.updateMany({
    where: { id: current.id, status: previous },
    data: { status: CREATING },
  });
  return taken.count === 1 ? { id: current.id, previous } : null;
}

/** Uber creó el envío: la reserva pasa a ser el delivery real. */
export async function completeDispatch(
  claim: DispatchClaim,
  base: DispatchBase,
  uber: { uberDeliveryId: string; uberTrackingUrl: string | null; status: string; quoteAmount: number | null }
) {
  return db.delivery.update({
    where: { id: claim.id },
    data: {
      ...base,
      ...uber,
      // Si se retomó un envío fallido o cancelado, se limpia todo lo del intento anterior.
      failureReason: null,
      attentionAckAt: null,
      pickupEta: null,
      dropoffEta: null,
      courierName: null,
      courierPhone: null,
      courierVehicle: null,
      liveSyncedAt: null,
      createdAt: new Date(),
    },
  });
}

/**
 * El despacho falló SIN crear nada en Uber (ej. sin cobertura, cotización más
 * cara): se deshace la reserva y el pedido queda exactamente como estaba.
 */
export async function releaseDispatch(claim: DispatchClaim): Promise<void> {
  if (claim.previous !== "none") {
    await db.delivery.updateMany({ where: { id: claim.id, status: CREATING }, data: { status: claim.previous } });
  } else {
    await db.delivery.deleteMany({ where: { id: claim.id, status: CREATING } });
  }
}

/** El despacho falló: el pedido queda como "failed" con el motivo, visible en el dashboard. */
export async function failDispatch(claim: DispatchClaim, failureReason: string) {
  return db.delivery.update({
    where: { id: claim.id },
    data: { status: "failed", failureReason, uberDeliveryId: null, uberTrackingUrl: null },
  });
}

/** Reservas que quedaron a medias pasan a "failed" para que la tienda las revise. */
export async function expireStaleDispatches(shop: string): Promise<void> {
  await db.delivery.updateMany({
    where: { shop, status: CREATING, updatedAt: { lt: new Date(Date.now() - STALE_CREATING_MS) } },
    data: { status: "failed", failureReason: STALE_CREATING_REASON },
  });
}
