import { authenticate, unauthenticated } from "../shopify.server";
import type { ActionFunctionArgs } from "react-router";
import db from "../db.server";
import {
  getDeliveryQuote,
  createDelivery,
  uberCredsFromConfig,
  describeUberError,
  isUncertainDeliveryCreation,
} from "../services/uber-direct.server";
import { claimDispatch, completeDispatch, failDispatch, UNCERTAIN_CREATION_REASON } from "../lib/dispatch-claim.server";
import { logError, logInfo } from "../lib/logger.server";
import { toPackageSize, sizeFromGrams, effectiveSize } from "../lib/package-size";
import { normalizeChileanPhone } from "../lib/phone";
import { fulfillOrderWithTracking } from "../lib/fulfillment.server";
import { isUberTestShop } from "../lib/test-shops.server";
import { buildManifest, type ManifestLine } from "../lib/manifest";
import { notifyDeliveryProblem, notifyNewOrder } from "../lib/notifications.server";
import { toUndeliverableAction } from "../lib/test-scenarios";

type OrderPayload = {
  id: number;
  name: string;
  note: string | null;
  total_price: string;
  shipping_lines: Array<{ title: string; code: string | null }>;
  shipping_address: {
    name: string;
    address1: string;
    city: string;
    zip: string;
    phone: string | null;
  } | null;
  billing_address: { phone: string | null } | null;
  line_items: Array<{ title: string; quantity: number; grams: number; price: string; requires_shipping: boolean }>;
  customer: { phone: string | null; email: string | null } | null;
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { topic, shop, payload } = await authenticate.webhook(request);

  if (topic !== "ORDERS_PAID") return new Response("OK", { status: 200 });

  const order = payload as OrderPayload;

  // Solo procesar órdenes con envío Fium. Se identifica por el service_code de
  // carrier.rates ("uber_direct"), que no cambia si se renombra la tarifa.
  // El título queda como respaldo (mismo criterio que el dashboard).
  const isUberOrder = order.shipping_lines?.some((l) => {
    if (l.code === "uber_direct") return true;
    const title = (l.title ?? "").toLowerCase();
    return title.includes("fium") || title.includes("uber");
  });
  if (!isUberOrder) return new Response("OK", { status: 200 });

  const config = await db.storeConfig.findUnique({ where: { shop } });
  if (!config || !order.shipping_address) return new Response("OK", { status: 200 });

  const shopifyOrderId = `gid://shopify/Order/${order.id}`;

  // Evitar duplicados (el índice único shop+orderId es la red de seguridad final)
  const existing = await db.delivery.findUnique({
    where: { shop_orderId: { shop, orderId: shopifyOrderId } },
  });
  if (existing) return new Response("OK", { status: 200 });

  // Productos con su peso por unidad: el despacho manual los lee de aquí para
  // mandárselos a Uber (la API GraphQL ya no da el peso por producto).
  const manifestLines: ManifestLine[] = (order.line_items ?? [])
    .filter((i) => i.requires_shipping !== false)
    .map((i) => ({ title: i.title, quantity: i.quantity, grams: i.grams ?? 0, unitPrice: Number(i.price) || 0 }));
  // Número, cliente y comuna: los usan los avisos por correo (pedido nuevo y recordatorio).
  const orderMeta = {
    orderNumber: order.name,
    customerName: order.shipping_address.name,
    customerComuna: order.shipping_address.city,
    customerAddress: order.shipping_address.address1,
    customerPhone:
      normalizeChileanPhone(order.shipping_address.phone) ||
      normalizeChileanPhone(order.customer?.phone) ||
      normalizeChileanPhone(order.billing_address?.phone) ||
      null,
    orderTotal: Number(order.total_price) || null,
    orderNote: order.note?.trim() || null,
  };
  try {
    await db.orderManifest.upsert({
      where: { shop_orderId: { shop, orderId: shopifyOrderId } },
      create: { shop, orderId: shopifyOrderId, items: manifestLines, ...orderMeta },
      update: { items: manifestLines, ...orderMeta },
    });
  } catch (err) {
    // No bloquea: sin esto el despacho manual igual funciona, con el peso repartido.
    logError("orders.paid/manifest", err, { shop, orderNumber: order.name });
  }

  // Modo manual: la orden aparece en el dashboard vía Shopify API, sin crear delivery
  if (!config.autoDispatch) {
    await notifyNewOrder(shop, shopifyOrderId);
    return new Response("OK", { status: 200 });
  }

  // Campos comunes del delivery, sea éxito o fallo
  const baseData = {
    shop,
    orderId: shopifyOrderId,
    orderNumber: order.name,
    customerName: order.shipping_address.name,
    customerAddress: order.shipping_address.address1,
    customerComuna: order.shipping_address.city,
  };

  // 1) Reservar el pedido ANTES de llamar a Uber. Si Shopify reenvía este webhook
  // mientras esperamos a Uber, el reintento choca con la reserva y no pide un
  // segundo courier (ver dispatch-claim.server.ts).
  const claim = await claimDispatch(baseData, { retakeFailed: false });
  if (!claim) {
    logInfo("orders.paid/duplicate", "pedido ya reservado o despachado (reintento de webhook)", {
      shop,
      orderNumber: order.name,
    });
    return new Response("OK", { status: 200 });
  }

  // 2) Llamar a Uber (puede fallar) y guardar el resultado en la reserva
  let uber: { uberDeliveryId: string; uberTrackingUrl: string | null; status: string; quoteAmount: number } | null =
    null;
  try {
    // Credenciales de Uber de esta tienda. Si no conectó su cuenta, esto lanza y
    // el delivery queda como "failed" (visible en el dashboard para despacho manual).
    const creds = uberCredsFromConfig(config);

    const pickupAddress = {
      streetAddress: [config.address],
      city: config.comuna,
      state: config.region,
      zipCode: config.zipCode,
    };
    const dropoffAddress = {
      streetAddress: [order.shipping_address.address1],
      city: order.shipping_address.city,
      state: order.shipping_address.city,
      zipCode: order.shipping_address.zip,
    };

    const quote = await getDeliveryQuote(creds, { pickupAddress, dropoffAddress });

    // Uber no puede ejecutar el envío sin teléfono. Si la orden no trae el del
    // cliente, usamos el teléfono de la tienda como respaldo y lo dejamos trazado.
    const customerPhone = orderMeta.customerPhone;
    const dropoffPhone = customerPhone || normalizeChileanPhone(config.phone) || "";
    if (!customerPhone && dropoffPhone) {
      logInfo(
        "orders.paid/phone-fallback",
        "Orden sin teléfono del cliente; se usó el teléfono de la tienda para el envío",
        { shop, orderNumber: order.name }
      );
    }

    // Tamaño según el peso total del pedido (Uber lo usa para elegir vehículo).
    // Sin peso cargado, se usa el tamaño por defecto de la tienda.
    const totalGrams = manifestLines.reduce((sum, l) => sum + l.grams * l.quantity, 0);
    const packageSize = effectiveSize(sizeFromGrams(totalGrams) ?? toPackageSize(config.packageSize), config.carOnly);
    const manifest = buildManifest(manifestLines, packageSize);

    const delivery = await createDelivery(creds, {
      quoteId: quote.id,
      pickupName: config.contactName,
      pickupAddress,
      // Uber exige E.164; tiendas antiguas pueden tener el teléfono guardado sin formato.
      pickupPhone: normalizeChileanPhone(config.phone) || config.phone,
      pickupNotes: config.pickupNotes || undefined,
      dropoffName: order.shipping_address.name,
      dropoffAddress,
      dropoffPhone,
      dropoffNotes: order.note?.trim() || undefined,
      manifestItems: manifest.items,
      manifestTotalValue: manifest.totalValue,
      externalId: order.name,
      undeliverableAction: toUndeliverableAction(config.undeliverableAction),
      // Robo-courier de Uber (sandbox) SOLO para la tienda de review de Shopify.
      testMode: isUberTestShop(shop),
    });

    uber = {
      uberDeliveryId: delivery.id,
      uberTrackingUrl: delivery.trackingUrl ?? null,
      status: delivery.status,
      quoteAmount: quote.fee / 100,
    };
  } catch (err) {
    logError("orders.paid/auto-dispatch", err, { shop, orderNumber: order.name });
    // Si Uber no respondió al CREAR el envío, puede que igual lo haya creado: se
    // avisa a la tienda para que revise su panel de Uber antes de reintentar.
    const reason = isUncertainDeliveryCreation(err) ? UNCERTAIN_CREATION_REASON : describeUberError(err);
    const failed = await failDispatch(claim, reason);
    await notifyDeliveryProblem(failed.id, "auto_failed", failed.failureReason);
  }

  // Fuera del try: el envío YA existe en Uber, así que un error al guardarlo no
  // puede marcarlo como "falló" (invitaría a despacharlo de nuevo). Si esto
  // fallara, la reserva queda en "creating" y el dashboard la muestra como
  // "quedó a medias, revisa Uber".
  if (uber) await completeDispatch(claim, baseData, uber);

  // 3) Marcar fulfilled en Shopify con el tracking de Uber — solo si el envío
  // se creó OK (los reintentos duplicados ya salieron en el paso 1). Usa el token offline guardado.
  if (uber) {
    try {
      const { admin } = await unauthenticated.admin(shop);
      await fulfillOrderWithTracking(
        admin,
        shopifyOrderId,
        uber.uberTrackingUrl,
        "orders.paid/auto-fulfill"
      );
    } catch (err) {
      logError("orders.paid/auto-fulfill", err, { shop, orderNumber: order.name });
    }
  }

  return new Response("OK", { status: 200 });
};
