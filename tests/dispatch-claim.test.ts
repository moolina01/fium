import { beforeEach, describe, expect, it, vi } from "vitest";

// Reserva de despacho: un pedido nunca debe terminar con dos couriers en Uber,
// aunque Shopify reenvíe el webhook o la tienda apriete "Enviar" dos veces.
// Se simula la DB en memoria, con el índice único (shop, orderId) de verdad.

type Row = Record<string, any> & { id: string; shop: string; orderId: string; status: string; updatedAt: Date };

const mem = vi.hoisted(() => ({ rows: [] as any[], seq: 0 }));

function matches(row: Row, where: Record<string, any>): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("lt" in v) return row[k] < v.lt;
      if ("not" in v) return row[k] !== v.not;
      if ("notIn" in v) return !v.notIn.includes(row[k]);
    }
    return row[k] === v;
  });
}

const db = vi.hoisted(() => ({
  delivery: {} as Record<string, any>,
  storeConfig: { findUnique: vi.fn() },
  orderManifest: { upsert: vi.fn() },
}));
db.delivery = {
  create: vi.fn(async ({ data }: { data: any }) => {
    if (mem.rows.some((r) => r.shop === data.shop && r.orderId === data.orderId)) {
      throw Object.assign(new Error("Unique constraint"), { code: "P2002" });
    }
    const row = { id: `d${++mem.seq}`, createdAt: new Date(), updatedAt: new Date(), ...data };
    mem.rows.push(row);
    return { ...row };
  }),
  findUnique: vi.fn(async ({ where }: { where: any }) => {
    const key = where.shop_orderId;
    const row = key ? mem.rows.find((r) => r.shop === key.shop && r.orderId === key.orderId) : mem.rows.find((r) => r.id === where.id);
    return row ? { ...row } : null;
  }),
  update: vi.fn(async ({ where, data }: { where: any; data: any }) => {
    const row = mem.rows.find((r) => r.id === where.id);
    if (!row) throw new Error("not found");
    Object.assign(row, data, { updatedAt: new Date() });
    return { ...row };
  }),
  updateMany: vi.fn(async ({ where, data }: { where: any; data: any }) => {
    const hit = mem.rows.filter((r) => matches(r, where));
    hit.forEach((r) => Object.assign(r, data, { updatedAt: new Date() }));
    return { count: hit.length };
  }),
  deleteMany: vi.fn(async ({ where }: { where: any }) => {
    const before = mem.rows.length;
    mem.rows = mem.rows.filter((r) => !matches(r, where));
    return { count: before - mem.rows.length };
  }),
};
vi.mock("../app/db.server", () => ({ default: db }));

const shopify = vi.hoisted(() => ({ webhook: vi.fn() }));
vi.mock("../app/shopify.server", () => ({
  authenticate: { webhook: shopify.webhook },
  unauthenticated: { admin: vi.fn(async () => ({ admin: {} })) },
}));

const uber = vi.hoisted(() => ({ getDeliveryQuote: vi.fn(), createDelivery: vi.fn() }));
vi.mock("../app/services/uber-direct.server", async (importOriginal) => {
  const real = await importOriginal<typeof import("../app/services/uber-direct.server")>();
  return {
    ...real,
    getDeliveryQuote: uber.getDeliveryQuote,
    createDelivery: uber.createDelivery,
    uberCredsFromConfig: () => ({ clientId: "c", clientSecret: "s", customerId: "cust" }),
  };
});

const notify = vi.hoisted(() => ({ problem: vi.fn(), newOrder: vi.fn() }));
vi.mock("../app/lib/notifications.server", () => ({
  notifyDeliveryProblem: notify.problem,
  notifyNewOrder: notify.newOrder,
}));
const fulfill = vi.hoisted(() => vi.fn());
vi.mock("../app/lib/fulfillment.server", () => ({ fulfillOrderWithTracking: fulfill }));

import { action } from "../app/routes/webhooks.orders.paid";
import { UberApiError, UberNoResponseError } from "../app/services/uber-direct.server";
import {
  claimDispatch,
  completeDispatch,
  expireStaleDispatches,
  releaseDispatch,
  STALE_CREATING_REASON,
  UNCERTAIN_CREATION_REASON,
} from "../app/lib/dispatch-claim.server";

const SHOP = "tienda.myshopify.com";
const ORDER_GID = "gid://shopify/Order/1050";
const base = {
  shop: SHOP, orderId: ORDER_GID, orderNumber: "#1050",
  customerName: "María", customerAddress: "Av. Grecia 2150", customerComuna: "Ñuñoa",
};
const store = {
  shop: SHOP, autoDispatch: true, address: "Av. Providencia 1234", comuna: "Providencia", region: "RM",
  zipCode: "7500000", contactName: "Tienda", phone: "+56911111111", packageSize: "small", carOnly: false,
  pickupNotes: null, undeliverableAction: "leave_at_door",
};
const paidOrder = {
  id: 1050, name: "#1050", note: null, total_price: "15000",
  shipping_lines: [{ title: "Fium Express", code: "uber_direct" }],
  shipping_address: { name: "María", address1: "Av. Grecia 2150", city: "Ñuñoa", zip: "", phone: "+56922222222" },
  billing_address: null,
  line_items: [{ title: "Polera", quantity: 1, grams: 300, price: "15000", requires_shipping: true }],
  customer: null,
};

function webhook() {
  return action({ request: new Request("https://app/webhooks/orders/paid", { method: "POST" }), params: {}, context: {} } as never);
}

beforeEach(() => {
  mem.rows = [];
  mem.seq = 0;
  db.storeConfig.findUnique.mockResolvedValue(store);
  shopify.webhook.mockResolvedValue({ topic: "ORDERS_PAID", shop: SHOP, payload: paidOrder });
  uber.getDeliveryQuote.mockResolvedValue({ id: "dqt_1", fee: 382800 });
  uber.createDelivery.mockResolvedValue({ id: "del_1", status: "pending", trackingUrl: "https://track/1", fee: 382800 });
});

describe("webhook orders/paid (auto-despacho)", () => {
  it("Shopify reenvía el aviso mientras Uber está lento → UN solo courier", async () => {
    // Uber tarda: el segundo aviso llega mientras el primero sigue esperando.
    let releaseUber!: () => void;
    uber.createDelivery.mockImplementation(
      () => new Promise((resolve) => {
        releaseUber = () => resolve({ id: "del_1", status: "pending", trackingUrl: "https://track/1", fee: 382800 });
      })
    );

    const first = webhook();
    await vi.waitFor(() => expect(uber.createDelivery).toHaveBeenCalledTimes(1));
    const second = await webhook(); // el reintento de Shopify
    expect(second.status).toBe(200);
    releaseUber();
    await first;

    expect(uber.createDelivery).toHaveBeenCalledTimes(1);
    expect(mem.rows).toHaveLength(1);
    expect(mem.rows[0]).toMatchObject({ status: "pending", uberDeliveryId: "del_1", uberTrackingUrl: "https://track/1" });
    expect(fulfill).toHaveBeenCalledTimes(1);
  });

  it("aviso repetido después de despachar → no llama a Uber", async () => {
    await webhook();
    await webhook();
    expect(uber.createDelivery).toHaveBeenCalledTimes(1);
  });

  it("Uber rechaza (sin cobertura) → queda 'failed' con el motivo y se avisa", async () => {
    uber.getDeliveryQuote.mockRejectedValue(new UberApiError("Uber API POST /delivery_quotes", 400, '{"code":"out_of_service_area"}'));
    await webhook();
    expect(mem.rows[0]).toMatchObject({ status: "failed", failureReason: "La dirección del cliente queda fuera de la cobertura de Uber Direct." });
    expect(notify.problem).toHaveBeenCalledTimes(1);
    expect(fulfill).not.toHaveBeenCalled();
  });

  it("Uber no responde al crear el envío → 'failed' pidiendo revisar Uber (pudo crearse)", async () => {
    uber.createDelivery.mockRejectedValue(new UberNoResponseError("Uber API POST /deliveries: sin respuesta de Uber (timeout)"));
    await webhook();
    expect(mem.rows[0]).toMatchObject({ status: "failed", failureReason: UNCERTAIN_CREATION_REASON });
  });

  it("si falla el guardado DESPUÉS de crear en Uber, no queda como 'failed' (no invita a reenviar)", async () => {
    db.delivery.update.mockRejectedValueOnce(new Error("DB caída"));
    await webhook().catch(() => {});
    expect(mem.rows[0].status).toBe("creating");
  });
});

describe("reserva de despacho (botón manual)", () => {
  it("dos clics/pestañas a la vez → solo uno reserva", async () => {
    const [a, b] = await Promise.all([
      claimDispatch(base, { retakeFailed: true }),
      claimDispatch(base, { retakeFailed: true }),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
  });

  it("pedido ya despachado → no se puede reservar", async () => {
    const claim = await claimDispatch(base, { retakeFailed: true });
    await completeDispatch(claim!, base, { uberDeliveryId: "del_1", uberTrackingUrl: null, status: "pending", quoteAmount: 3828 });
    expect(await claimDispatch(base, { retakeFailed: true })).toBeNull();
  });

  it("envío anterior fallido → se puede reintentar; si vuelve a fallar sin crear nada, queda como estaba", async () => {
    mem.rows.push({ id: "old", ...base, status: "failed", failureReason: "Sin couriers", updatedAt: new Date() });
    const claim = await claimDispatch(base, { retakeFailed: true });
    expect(claim).toEqual({ id: "old", previous: "failed" });
    await releaseDispatch(claim!);
    expect(mem.rows).toEqual([expect.objectContaining({ id: "old", status: "failed", failureReason: "Sin couriers" })]);
  });

  it("pedido nuevo que falla sin crear nada → se borra la reserva", async () => {
    const claim = await claimDispatch(base, { retakeFailed: true });
    await releaseDispatch(claim!);
    expect(mem.rows).toHaveLength(0);
  });

  it("el webhook no retoma envíos fallidos (los resuelve la tienda)", async () => {
    mem.rows.push({ id: "old", ...base, status: "failed", updatedAt: new Date() });
    expect(await claimDispatch(base, { retakeFailed: false })).toBeNull();
  });

  it("reserva que quedó a medias (servidor reiniciado) → 'failed' con aviso de revisar Uber", async () => {
    mem.rows.push({ id: "stuck", ...base, status: "creating", updatedAt: new Date(Date.now() - 5 * 60_000) });
    mem.rows.push({ id: "fresh", ...base, orderId: "gid://shopify/Order/2", status: "creating", updatedAt: new Date() });
    await expireStaleDispatches(SHOP);
    expect(mem.rows.find((r) => r.id === "stuck")).toMatchObject({ status: "failed", failureReason: STALE_CREATING_REASON });
    expect(mem.rows.find((r) => r.id === "fresh")!.status).toBe("creating");
  });
});

describe("la tienda cancela un envío y lo vuelve a despachar", () => {
  it("cancelado por la tienda → se puede despachar de nuevo; si falla sin crear nada, vuelve a 'canceled'", async () => {
    mem.rows.push({ id: "c1", ...base, status: "canceled", uberDeliveryId: "del_old", updatedAt: new Date() });
    const claim = await claimDispatch(base, { retakeFailed: true });
    expect(claim).toEqual({ id: "c1", previous: "canceled" });
    await releaseDispatch(claim!);
    expect(mem.rows[0]).toMatchObject({ status: "canceled", uberDeliveryId: "del_old" });
  });

  it("re-despacho OK → la fila pasa al envío nuevo y se limpia lo del anterior", async () => {
    mem.rows.push({ id: "c1", ...base, status: "canceled", uberDeliveryId: "del_old", failureReason: "Cancelaste…", courierName: "Juan", updatedAt: new Date() });
    const claim = await claimDispatch(base, { retakeFailed: true });
    await completeDispatch(claim!, base, { uberDeliveryId: "del_new", uberTrackingUrl: "https://t/new", status: "pending", quoteAmount: 3000 });
    expect(mem.rows[0]).toMatchObject({ status: "pending", uberDeliveryId: "del_new", failureReason: null, courierName: null });
  });

  it("el webhook automático no re-despacha un pedido que la tienda canceló", async () => {
    mem.rows.push({ id: "c1", ...base, status: "canceled", updatedAt: new Date() });
    expect(await claimDispatch(base, { retakeFailed: false })).toBeNull();
  });
});
