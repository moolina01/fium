import { beforeEach, describe, expect, it, vi } from "vitest";

// La tienda cancela un envío desde Fium: se cancela en Uber, se reabre el pedido en
// Shopify y vuelve a "Por despachar". Se simulan la DB, Uber y Shopify.
const mem = vi.hoisted(() => ({ row: null as any }));
const db = vi.hoisted(() => ({
  delivery: {
    findFirst: vi.fn(async () => (mem.row ? { ...mem.row } : null)),
    update: vi.fn(async ({ data }: any) => Object.assign(mem.row, data)),
    updateMany: vi.fn(async ({ where, data }: any) => {
      const st = where.status;
      const ok = mem.row && mem.row.id === where.id &&
        (typeof st === "string" ? mem.row.status === st : st?.notIn ? !st.notIn.includes(mem.row.status) : true);
      if (ok) Object.assign(mem.row, data);
      return { count: ok ? 1 : 0 };
    }),
  },
}));
vi.mock("../app/db.server", () => ({ default: db }));
vi.mock("../app/shopify.server", () => ({ unauthenticated: { admin: vi.fn(async () => ({ admin: {} })) } }));
const fulfillment = vi.hoisted(() => ({ addFulfillmentEvent: vi.fn(), cancelOrderFulfillments: vi.fn() }));
vi.mock("../app/lib/fulfillment.server", () => fulfillment);
vi.mock("../app/lib/notifications.server", () => ({ notifyDeliveryProblem: vi.fn() }));
const uber = vi.hoisted(() => ({ cancelDelivery: vi.fn() }));
vi.mock("../app/services/uber-direct.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../app/services/uber-direct.server")>()),
  cancelDelivery: uber.cancelDelivery,
  getStoreUberCreds: async () => ({ clientId: "c", clientSecret: "s", customerId: "cust" }),
}));

import { applyUberStatus, cancelDeliveryByStore, STORE_CANCELED_NOTE } from "../app/lib/delivery-status.server";

const SHOP = "s.myshopify.com";
const cancel = () => cancelDeliveryByStore({} as never, SHOP, "d1", "test");

beforeEach(() => {
  mem.row = { id: "d1", shop: SHOP, orderId: "gid://shopify/Order/1", orderNumber: "#1001", status: "pickup", uberDeliveryId: "del_1" };
  uber.cancelDelivery.mockResolvedValue({});
  fulfillment.cancelOrderFulfillments.mockResolvedValue(true);
});

describe("cancelDeliveryByStore", () => {
  it("cancela en Uber, queda 'canceled' con la nota y reabre el pedido en Shopify", async () => {
    expect(await cancel()).toEqual({ ok: true });
    expect(uber.cancelDelivery).toHaveBeenCalledWith(expect.anything(), "del_1");
    expect(mem.row).toMatchObject({ status: "canceled", failureReason: STORE_CANCELED_NOTE });
    expect(fulfillment.cancelOrderFulfillments).toHaveBeenCalledWith({}, "gid://shopify/Order/1", "test");
  });

  it("Uber no deja cancelar (ej. ya retirado) → vuelve a su estado y no toca Shopify", async () => {
    uber.cancelDelivery.mockRejectedValue(new Error("cannot cancel"));
    const res = await cancel();
    expect(res).toHaveProperty("error");
    expect(mem.row.status).toBe("pickup");
    expect(fulfillment.cancelOrderFulfillments).not.toHaveBeenCalled();
  });

  it("Shopify no deja reabrir → avisa a la tienda qué hacer", async () => {
    fulfillment.cancelOrderFulfillments.mockResolvedValue(false);
    const res = await cancel();
    expect(res).toMatchObject({ ok: true, warning: expect.stringContaining("cancela la preparación") });
    expect(mem.row.status).toBe("canceled");
  });

  it("doble clic: el segundo no vuelve a llamar a Uber", async () => {
    await cancel();
    const second = await cancel();
    expect(second).toHaveProperty("error");
    expect(uber.cancelDelivery).toHaveBeenCalledTimes(1);
  });

  it("mientras se cancela, un estado atrasado de Uber no pisa la cancelación", async () => {
    mem.row.status = "canceling";
    const result = await applyUberStatus(mem.row, { status: "pickup_complete" } as never, "test");
    expect(result).toBe("canceling");
    expect(mem.row.status).toBe("canceling");
  });

  it("mientras se re-despacha, un aviso atrasado del envío ANTERIOR no marca problema", async () => {
    mem.row.status = "creating";
    const result = await applyUberStatus(mem.row, { status: "canceled" } as never, "test");
    expect(result).toBe("creating");
    expect(mem.row.status).toBe("creating");
  });
});
