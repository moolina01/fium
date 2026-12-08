import db from "../db.server";
import { unauthenticated } from "../shopify.server";
import { addFulfillmentEvent, cancelOrderFulfillments, type FulfillmentEventStatus } from "./fulfillment.server";
import { logError, logInfo } from "./logger.server";
import { notifyDeliveryProblem } from "./notifications.server";
import { cancelDelivery, getStoreUberCreds } from "../services/uber-direct.server";
import { CREATING } from "./dispatch-claim.server";

// Estado transitorio mientras la tienda cancela un envío (entre "en curso" y "canceled").
export const CANCELING = "canceling";

export const STORE_CANCELED_NOTE = "Cancelaste el envío anterior. Puedes despacharlo de nuevo.";

/**
 * La tienda cancela un envío desde Fium (dashboard o detalle del envío):
 *  1. Lo bloquea como "canceling" (atómico: dos clics no cancelan dos veces, y
 *     nadie puede re-despachar el pedido mientras tanto).
 *  2. Lo cancela en Uber. Si Uber se niega, vuelve a su estado anterior.
 *  3. Queda "canceled" y se reabre el pedido en Shopify (sin "enviado" ni el link
 *     de un envío muerto), así vuelve a "Por despachar" para despacharlo de nuevo.
 */
export async function cancelDeliveryByStore(
  admin: Parameters<typeof cancelOrderFulfillments>[0],
  shop: string,
  deliveryId: string,
  context: string
): Promise<{ ok: true; warning?: string } | { error: string }> {
  const delivery = await db.delivery.findFirst({ where: { id: deliveryId, shop } });
  if (!delivery?.uberDeliveryId) return { error: "Envío no encontrado." };

  const locked = await db.delivery.updateMany({
    where: { id: delivery.id, status: { notIn: ["creating", CANCELING, "canceled", "delivered", "returned", "failed"] } },
    data: { status: CANCELING },
  });
  if (locked.count === 0) {
    return { error: "Este envío ya no se puede cancelar (ya terminó o se está cancelando). Recarga la página." };
  }

  try {
    const creds = await getStoreUberCreds(shop);
    await cancelDelivery(creds, delivery.uberDeliveryId);
  } catch (e) {
    await db.delivery.updateMany({ where: { id: delivery.id, status: CANCELING }, data: { status: delivery.status } });
    logError(context, e, { deliveryId, shop });
    return { error: `Uber no permitió cancelar el envío: ${e instanceof Error ? e.message : "error desconocido"}` };
  }

  await db.delivery.update({
    where: { id: delivery.id },
    data: { status: "canceled", failureReason: STORE_CANCELED_NOTE },
  });
  logInfo(context, "La tienda canceló el envío", { shop, orderNumber: delivery.orderNumber });

  const reopened = await cancelOrderFulfillments(admin, delivery.orderId, context);
  if (!reopened) {
    return {
      ok: true,
      warning: `Envío ${delivery.orderNumber} cancelado en Uber, pero Shopify no dejó reabrir el pedido. Ábrelo en Shopify y cancela la preparación para poder despacharlo de nuevo.`,
    };
  }
  return { ok: true };
}

export const UBER_CANCELED_REASON =
  "Uber Direct canceló el envío (normalmente porque no encontró un courier disponible). Vuelve a despacharlo.";

// Motivos de Uber → español. Si llega un código desconocido se muestra legible
// ("item_damaged" → "item damaged") en vez de esconderlo.
const ISSUE_REASONS_ES: Array<[RegExp, string]> = [
  [/no.?courier|courier.?unavailable|couriers?_not_available|no_driver/i, "no había conductores disponibles"],
  [/customer.*(unavailable|not.?available|no.?show|unreachable|not.?respond)/i, "el cliente no estaba disponible o no contestó"],
  [/customer.*(refus|reject)/i, "el cliente rechazó el pedido"],
  [/cannot.?find.*address|address.?not.?found/i, "el conductor no encontró la dirección del cliente"],
  [/(address|location).*(wrong|invalid|incorrect|not.?found|inaccessible|issue)|cannot.?access|unable.?to.?access/i, "el conductor no pudo llegar a la dirección"],
  [/too.?(large|big|heavy)|oversize|overweight|does.?not.?fit|item.?size/i, "el pedido era muy grande o pesado para el conductor"],
  [/(store|merchant).*(closed|not.?ready|unavailable)|order.?not.?ready|pickup.?(issue|failed)/i, "el conductor no pudo retirar el pedido en tu tienda"],
  [/damag/i, "el pedido se dañó"],
  [/unsafe|safety/i, "el conductor reportó un problema de seguridad"],
];

export function describeIssueReason(reason: string | null | undefined): string | null {
  if (!reason) return null;
  for (const [re, es] of ISSUE_REASONS_ES) if (re.test(reason)) return es;
  return reason.replace(/[_-]+/g, " ").trim().toLowerCase() || null;
}

/** Texto para la tienda cuando Uber cancela el envío. */
export function uberCanceledReason(reason: string | null | undefined): string {
  const es = describeIssueReason(reason);
  return es ? `Uber Direct canceló el envío: ${es}. Vuelve a despacharlo.` : UBER_CANCELED_REASON;
}

/**
 * Texto para la tienda cuando Uber devuelve el pedido. "returned" en Uber significa
 * que se inició el viaje de vuelta, no que el pedido ya llegó: por eso "lo trae de vuelta".
 */
export function uberReturnedReason(reason: string | null | undefined): string {
  const es = describeIssueReason(reason);
  return es
    ? `El conductor no pudo entregar el pedido (${es}) y lo trae de vuelta a tu tienda.`
    : "El conductor no pudo entregar el pedido y lo trae de vuelta a tu tienda.";
}

const VALID_STATUSES = ["pending", "pickup", "pickup_complete", "dropoff", "delivered", "canceled", "returned"];

// Estados de Uber → eventos de fulfillment de Shopify, para que la línea de
// tiempo del pedido refleje el avance del envío.
const FULFILLMENT_EVENT_BY_STATUS: Record<string, FulfillmentEventStatus> = {
  pickup_complete: "IN_TRANSIT",
  dropoff: "OUT_FOR_DELIVERY",
  delivered: "DELIVERED",
};

type DeliveryRef = { id: string; shop: string; orderId: string; orderNumber: string; status: string };

type LiveDelivery = {
  status: string;
  trackingUrl?: string | null;
  pickupEta?: string | null;
  dropoffEta?: string | null;
  issueReason?: string | null;
  issueDebug?: Record<string, unknown>;
  courier?: {
    name: string;
    phone: string;
    vehicleType: string;
    vehicleMake?: string;
    vehicleModel?: string;
    vehicleColor?: string;
  } | null;
};

// Uber informa el color en inglés; se traducen los más comunes.
const COLORS_ES: Record<string, string> = {
  white: "blanco", black: "negro", silver: "plateado", gray: "gris", grey: "gris",
  red: "rojo", blue: "azul", green: "verde", yellow: "amarillo", orange: "naranjo",
  brown: "café", beige: "beige", gold: "dorado", purple: "morado",
};
const VEHICLE_TYPES_ES: Record<string, string> = {
  car: "Auto", motorcycle: "Moto", scooter: "Moto", bicycle: "Bicicleta", walker: "A pie",
};

/** "Toyota Prius blanco", o el tipo de vehículo ("Moto") si Uber no da marca/modelo. */
export function describeVehicle(courier: NonNullable<LiveDelivery["courier"]>): string | null {
  const makeModel = [courier.vehicleMake, courier.vehicleModel].filter(Boolean).join(" ").trim();
  if (makeModel) {
    const color = courier.vehicleColor ? COLORS_ES[courier.vehicleColor.toLowerCase()] ?? courier.vehicleColor.toLowerCase() : "";
    return [makeModel, color].filter(Boolean).join(" ");
  }
  return VEHICLE_TYPES_ES[courier.vehicleType?.toLowerCase()] ?? (courier.vehicleType || null);
}

function liveDetails(live: LiveDelivery) {
  const toDate = (iso?: string | null) => (iso ? new Date(iso) : null);
  return {
    pickupEta: toDate(live.pickupEta),
    dropoffEta: toDate(live.dropoffEta),
    courierName: live.courier?.name || null,
    courierPhone: live.courier?.phone || null,
    courierVehicle: live.courier ? describeVehicle(live.courier) : null,
    liveSyncedAt: new Date(),
    ...(live.trackingUrl ? { uberTrackingUrl: live.trackingUrl } : {}),
  };
}

/**
 * Aplica a un delivery lo que reporta Uber (vía webhook o consultando la API):
 * estado, ETA y conductor. Única implementación para el webhook, el dashboard y
 * el detalle del envío. Devuelve el estado con el que queda el delivery.
 */
export async function applyUberStatus(
  delivery: DeliveryRef,
  live: LiveDelivery,
  context: string
): Promise<string> {
  // La tienda está cancelando este envío, o re-despachando el pedido (la fila aún
  // tiene el ID de Uber del envío ANTERIOR): lo que Uber reporte de ese envío no
  // debe pisar la operación en curso.
  if (delivery.status === CANCELING || delivery.status === CREATING) return delivery.status;

  const details = liveDetails(live);

  if (!VALID_STATUSES.includes(live.status) || live.status === delivery.status) {
    // Mismo estado: igual se guardan ETA/conductor, que cambian mientras avanza.
    await db.delivery.update({ where: { id: delivery.id }, data: details });
    return delivery.status;
  }

  if (live.status === "canceled" || live.status === "returned") {
    // Para confirmar en qué campo manda Uber el motivo (ver extractIssueReason).
    logInfo(context, `Uber informó envío ${live.status}`, {
      shop: delivery.shop, orderNumber: delivery.orderNumber,
      issueReason: live.issueReason ?? null, uber: live.issueDebug ?? {},
    });
  }

  if (live.status === "canceled") {
    // Cancelado por la tienda: ya quedó "canceled" antes de llamar a Uber.
    if (delivery.status === "canceled" || delivery.status === "failed") return delivery.status;
    await handleUberCancellation(delivery, context, live.issueReason);
    return "failed";
  }

  // Solo si el estado sigue sin cambiar: si el webhook y el panel sincronizan a
  // la vez, uno solo aplica el cambio (y manda el evento y el aviso por correo).
  const returnedReason = live.status === "returned" ? uberReturnedReason(live.issueReason) : null;
  const changed = await db.delivery.updateMany({
    // Nunca pisar una cancelación de la tienda (en curso o terminada), aunque la
    // consulta a Uber haya salido antes de que la tienda cancelara.
    where: { id: delivery.id, status: { notIn: [live.status, CANCELING, CREATING, "canceled"] } },
    data: {
      status: live.status,
      ...details,
      // Devuelto: queda el motivo para el aviso del panel y el detalle del envío.
      ...(returnedReason && { failureReason: returnedReason }),
    },
  });
  if (changed.count === 0) return live.status;
  if (returnedReason) await notifyDeliveryProblem(delivery.id, "returned", describeIssueReason(live.issueReason));

  // Solo al entrar a un estado nuevo (ya filtrado arriba), para no duplicar eventos.
  const fulfillmentStatus = FULFILLMENT_EVENT_BY_STATUS[live.status];
  if (fulfillmentStatus) {
    try {
      const { admin } = await unauthenticated.admin(delivery.shop);
      await addFulfillmentEvent(admin, delivery.orderId, fulfillmentStatus, `${context}/fulfillment-event`);
    } catch (err) {
      logError(`${context}/fulfillment-event`, err, { deliveryId: delivery.id, status: live.status });
    }
  }
  return live.status;
}

/**
 * Uber canceló el envío por su cuenta (ej. no encontró courier). Las cancelaciones
 * hechas por la tienda desde el dashboard ya quedan en "canceled" antes de llamar
 * a Uber, así que nunca llegan aquí.
 *
 * Se marca como "failed" para que la orden reaparezca en "Por despachar" con la
 * alerta y el motivo (mismo flujo que un auto-despacho fallido), y se cancela el
 * fulfillment en Shopify para que la orden deje de figurar como enviada.
 */
export async function handleUberCancellation(
  delivery: { id: string; shop: string; orderId: string; orderNumber: string },
  context: string,
  issueReason?: string | null
): Promise<void> {
  const failureReason = uberCanceledReason(issueReason);
  // Solo una vez por cancelación, aunque el webhook y el panel la vean a la vez.
  const changed = await db.delivery.updateMany({
    where: { id: delivery.id, status: { notIn: ["failed", "canceled", CANCELING, CREATING] } },
    data: { status: "failed", failureReason },
  });
  if (changed.count === 0) return;
  await notifyDeliveryProblem(delivery.id, "canceled", describeIssueReason(issueReason));
  logInfo(context, "Uber canceló el envío — vuelve a 'Por despachar'", {
    shop: delivery.shop,
    orderNumber: delivery.orderNumber,
  });

  try {
    const { admin } = await unauthenticated.admin(delivery.shop);
    await cancelOrderFulfillments(admin, delivery.orderId, context);
  } catch (err) {
    logError(context, err, { deliveryId: delivery.id });
  }
}

/**
 * La tienda quiere reenviar un pedido que Uber devolvió: se reabre en Shopify
 * (se cancela el fulfillment) y en Fium queda como envío fallido, igual que
 * cuando Uber cancela, para despacharlo de nuevo desde el detalle del pedido.
 */
export async function reopenReturnedDelivery(
  admin: Parameters<typeof cancelOrderFulfillments>[0],
  shop: string,
  deliveryId: string
): Promise<{ orderId: string } | { error: string }> {
  const delivery = await db.delivery.findFirst({ where: { id: deliveryId, shop, status: "returned" } });
  if (!delivery) return { error: "Este envío ya no está devuelto. Recarga la página." };
  const reopened = await cancelOrderFulfillments(admin, delivery.orderId, "resend-returned");
  if (!reopened) return { error: "No pudimos reabrir el pedido en Shopify. Intenta de nuevo en unos segundos." };
  await db.delivery.updateMany({
    where: { id: delivery.id, status: "returned" },
    data: { status: "failed", attentionAckAt: new Date() },
  });
  logInfo("resend-returned", "Pedido devuelto reabierto para reenviar", { shop, orderNumber: delivery.orderNumber });
  return { orderId: delivery.orderId.split("/").pop() ?? "" };
}
