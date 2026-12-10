import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  graphql: vi.fn(), authenticate: vi.fn(),
  prisma: {
    shopPlan: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    bulkEdit: { create: vi.fn(), update: vi.fn() },
    priceHistory: { createMany: vi.fn() },
    $transaction: vi.fn(),
  },
}));
vi.mock("../app/shopify.server", () => ({ authenticate: { admin: mocks.authenticate } }));
vi.mock("../app/db.server", () => ({ default: mocks.prisma }));
vi.mock("@shopify/shopify-app-react-router/server", () => ({ boundary: {} }));
import { action } from "../app/routes/app.bulk-edit.jsx";

const change = (productId = "p1", field = "title", overrides = {}) => ({
  productId, productTitle: `Offline ${productId}`, variantId: null,
  field, oldValue: "Original", newValue: "Updated", modificationType: "exact", ...overrides,
});
const response = value => ({ json: async () => value });
const request = (changes = [change()], overrides = {}) => ({ request: new Request("https://offline.example/app/bulk-edit", {
  method: "POST", body: new URLSearchParams({ intent: "execute", editName: "Offline receipt test",
    changes: JSON.stringify(changes), selection: JSON.stringify({ version: 1,
      products: [...new Set(changes.map(row => row.productId))].map(id => ({ id, variantIds: ["v1", "v2"] })),
    }), ...overrides,
  }),
}) });
let events, state;
const storedRows = () => state.rows;
const lastStatus = () => state.run?.status;
const writes = () => mocks.graphql.mock.calls.filter(([query]) => /\bmutation\b/.test(query));

beforeEach(() => {
  vi.resetAllMocks();
  events = [];
  state = { run: null, rows: [], monthlyEdits: 0 };
  mocks.authenticate.mockResolvedValue({ admin: { graphql: mocks.graphql }, session: { shop: "offline.myshopify.com" } });
  mocks.prisma.shopPlan.findUnique.mockResolvedValue({ plan: "unlimited" });
  mocks.prisma.bulkEdit.create.mockImplementation(async ({ data }) => {
    events.push("receipt"); state.run = { id: "offline-run", ...structuredClone(data) }; return { ...state.run };
  });
  mocks.prisma.bulkEdit.update.mockImplementation(async ({ data }) => {
    events.push(`status:${data.status}`); Object.assign(state.run, data); return { ...state.run };
  });
  mocks.prisma.priceHistory.createMany.mockImplementation(async ({ data }) => {
    events.push(`rows:${data[0]?.productId}`); state.rows.push(...structuredClone(data)); return { count: data.length };
  });
  mocks.prisma.shopPlan.update.mockImplementation(async () => { events.push("usage"); state.monthlyEdits++; return {}; });
  mocks.prisma.$transaction.mockImplementation(async callback => {
    const before = structuredClone(state);
    events.push("tx:start");
    try { const result = await callback(mocks.prisma); events.push("tx:commit"); return result; }
    catch (error) { state = before; events.push("tx:rollback"); throw error; }
  });
  mocks.graphql.mockImplementation(async (query, { variables } = {}) => {
    events.push(`shopify:${variables?.input?.id || "other"}`);
    if (query.includes("mutation productUpdate")) return response({ data: { productUpdate: { product: { id: variables.input.id }, userErrors: [] } } });
    throw new Error(`Unexpected offline operation: ${query}`);
  });
});

describe("manual execute durable history lifecycle (fully offline)", () => {
  it("creates a processing receipt first and checkpoints each product before the next Shopify mutation", async () => {
    mocks.graphql.mockImplementation(async (query, { variables }) => {
      expect(state.run.status).toBe("processing");
      if (variables.input.id === "p2") {
        expect(storedRows()).toHaveLength(1);
        expect(events.slice(-1)).toEqual(["tx:commit"]);
      }
      events.push(`shopify:${variables.input.id}`);
      return response({ data: { productUpdate: { product: { id: variables.input.id }, userErrors: [] } } });
    });
    const result = await action(request([change(), change("p2")]));
    expect(events[0]).toBe("receipt");
    expect(result).toMatchObject({ success: true, runId: "offline-run", status: "completed", persistedStatus: "completed",
      successCount: 2, errorCount: 0, unknownCount: 0, skippedCount: 0, historyWarning: null });
    expect(lastStatus()).toBe("completed");
    expect(storedRows().map(row => row.bulkEditId)).toEqual(["offline-run", "offline-run"]);
    expect(storedRows().every(row => row.bulkEditName === "Offline receipt test")).toBe(true);
    expect(result.undoChanges).toHaveLength(2);
    expect(state.monthlyEdits).toBe(1);
  });

  it("does not call Shopify when receipt creation fails", async () => {
    mocks.prisma.bulkEdit.create.mockRejectedValue(new Error("Offline database unavailable"));
    const result = await action(request());
    expect(result).toMatchObject({ success: false, status: "history_error", persistedStatus: null, runId: null,
      successCount: 0, errorCount: 0, unknownCount: 0, skippedCount: 1, undoChanges: [] });
    expect(result.historyWarning).toMatch(/Nothing was applied/);
    expect(mocks.graphql).not.toHaveBeenCalled();
    expect(mocks.prisma.priceHistory.createMany).not.toHaveBeenCalled();
    expect(mocks.prisma.shopPlan.update).not.toHaveBeenCalled();
  });

  it("stores the full submitted plan and returns full undo beyond the old fifty-row preview", async () => {
    const changes = Array.from({ length: 61 }, (_, i) => change(`p${i}`));
    const result = await action(request(changes));
    expect(JSON.parse(state.run.changes)).toEqual(changes);
    expect(state.run.productCount).toBe(61);
    expect(result).toMatchObject({ status: "completed", successCount: 61 });
    expect(result.undoChanges).toHaveLength(61);
    expect(storedRows()).toHaveLength(61);
  });

  it("stops before product two after a detail checkpoint failure, preserving immediate undo for product one", async () => {
    mocks.prisma.priceHistory.createMany.mockRejectedValue(new Error("Offline checkpoint unavailable"));
    const result = await action(request([change(), change("p2")]));
    expect(writes()).toHaveLength(1);
    expect(result).toMatchObject({ success: false, status: "history_error", persistedStatus: "history_error",
      runId: "offline-run", successCount: 1, errorCount: 0, skippedCount: 1, unknownCount: 0 });
    expect(result.historyWarning).toMatch(/stopped.*could not be saved/);
    expect(result.undoChanges).toHaveLength(1);
    expect(result.undoChanges[0].productId).toBe("p1");
    expect(storedRows()).toHaveLength(0);
    expect(lastStatus()).toBe("history_error");
  });

  it("rolls back detail rows and stops if the processing heartbeat fails", async () => {
    const update = mocks.prisma.bulkEdit.update.getMockImplementation();
    mocks.prisma.bulkEdit.update.mockImplementation(options => {
      if (options.data.status === "processing") throw new Error("Offline heartbeat failed");
      return update(options);
    });
    const result = await action(request([change(), change("p2")]));
    expect(result).toMatchObject({ success: false, status: "history_error", successCount: 1, skippedCount: 1 });
    expect(writes()).toHaveLength(1);
    expect(storedRows()).toHaveLength(0);
    expect(events).toContain("tx:rollback");
  });

  it("does not report completed if final status cannot be persisted", async () => {
    const update = mocks.prisma.bulkEdit.update.getMockImplementation();
    mocks.prisma.bulkEdit.update.mockImplementation(options => {
      if (options.data.status === "completed") throw new Error("Offline finalization failed");
      return update(options);
    });
    const result = await action(request());
    expect(result).toMatchObject({ success: false, status: "history_error", persistedStatus: "history_error", successCount: 1 });
    expect(storedRows()).toHaveLength(1);
    expect(result.undoChanges).toHaveLength(1);
    expect(lastStatus()).toBe("history_error");
    expect(state.monthlyEdits).toBe(0);
  });

  it("retains the known processing status if every post-mutation DB write fails", async () => {
    mocks.prisma.priceHistory.createMany.mockRejectedValue(new Error("Offline database down"));
    mocks.prisma.bulkEdit.update.mockRejectedValue(new Error("Offline database down"));
    const result = await action(request([change(), change("p2")]));
    expect(result).toMatchObject({ success: false, status: "history_error", persistedStatus: "processing", skippedCount: 1 });
    expect(lastStatus()).toBe("processing");
    expect(writes()).toHaveLength(1);
    expect(result.historyWarning).toBeTruthy();
  });

  it("rolls back completion if usage accounting fails and returns a history error, never false success", async () => {
    mocks.prisma.shopPlan.update.mockRejectedValue(new Error("Offline usage update failed"));
    const result = await action(request());
    expect(result).toMatchObject({ success: false, status: "history_error", persistedStatus: "history_error", successCount: 1 });
    expect(lastStatus()).toBe("history_error");
    expect(storedRows()).toHaveLength(1);
  });

  it("finalizes failed for unequivocal rejection without creating undo", async () => {
    mocks.graphql.mockResolvedValue(response({ data: { productUpdate: { product: null, userErrors: [{ message: "Title invalid" }] } } }));
    const result = await action(request());
    expect(result).toMatchObject({ success: false, status: "failed", successCount: 0, errorCount: 1, unknownCount: 0, undoChanges: [] });
    expect(storedRows()[0].changeSource).toBe("bulk_edit_failed");
    expect(lastStatus()).toBe("failed");
  });

  it("finalizes partial for confirmed success plus unequivocal rejection", async () => {
    mocks.graphql.mockImplementation(async (query, { variables }) => response({ data: { productUpdate: {
      product: { id: variables.input.id }, userErrors: variables.input.id === "p1" ? [] : [{ message: "Rejected" }],
    } } }));
    const result = await action(request([change(), change("p2")]));
    expect(result).toMatchObject({ success: false, status: "partial", successCount: 1, errorCount: 1, unknownCount: 0 });
    expect(result.undoChanges).toHaveLength(1);
    expect(lastStatus()).toBe("partial");
  });

  it.each([
    ["lost transport response", () => { throw new Error("Offline response lost after write"); }],
    ["lost JSON body", () => ({ json: async () => { throw new Error("Offline unreadable body"); } })],
    ["missing mutation payload", () => response({ data: {} })],
    ["empty claimed success", () => response({ data: { productUpdate: { product: null, userErrors: [] } } })],
    ["ambiguous resolver error", () => response({ errors: [{ message: "Resolver failed after dispatch" }] })],
    ["partial GraphQL errors", () => response({ errors: [{ message: "Incomplete result" }], data: { productUpdate: { userErrors: [] } } })],
  ])("marks %s as needs_verification rather than a safely replayable rejection", async (_, resultFor) => {
    mocks.graphql.mockImplementation(resultFor);
    const result = await action(request());
    expect(result).toMatchObject({ success: false, status: "needs_verification", successCount: 0, errorCount: 1,
      unknownCount: 1, skippedCount: 0, undoChanges: [] });
    expect(result.errors.flatMap(row => row.errors).join(" ")).toMatch(/outcome is unknown/);
    expect(storedRows()[0]).toMatchObject({ changeSource: "bulk_edit_unknown", oldPrice: "Original", newPrice: "Updated" });
    expect(lastStatus()).toBe("needs_verification");
    expect(writes()).toHaveLength(1);
  });

  it("does not relabel earlier successful groups when a later mutation response is lost", async () => {
    mocks.graphql.mockImplementation(async query => {
      if (query.includes("mutation metafieldsSet")) return response({ data: { metafieldsSet: { metafields: [{ id: "mf1" }], userErrors: [] } } });
      if (query.includes("mutation productUpdate")) throw new Error("Offline response lost");
      throw new Error("Must not reach variant mutation");
    });
    const result = await action(request([change("p1", "metafield::custom::test"), change(),
      change("p1", "sku", { variantId: "v1" }),
    ]));
    expect(result).toMatchObject({ success: false, status: "needs_verification", successCount: 1, errorCount: 2, unknownCount: 1 });
    expect(storedRows().map(row => row.changeSource)).toEqual(["bulk_edit", "bulk_edit_unknown", "bulk_edit_failed"]);
    expect(result.undoChanges).toHaveLength(1);
    expect(result.undoChanges[0].field).toBe("metafield::custom::test");
    expect(writes()).toHaveLength(2);
  });

  it("records an inventory failure when no location exists rather than claiming an empty completed run", async () => {
    mocks.graphql.mockResolvedValue(response({ data: { locations: { edges: [] } } }));
    const result = await action(request([change("p1", "inventoryQuantity", { variantId: "v1", oldValue: "1", newValue: "2" })]));
    expect(result).toMatchObject({ status: "failed", success: false, successCount: 0, errorCount: 1 });
    expect(storedRows()[0].changeSource).toBe("bulk_edit_failed");
    expect(writes()).toHaveLength(0);
  });

  it("preserves confirmed inventory rows and marks only the lost quantity request unknown", async () => {
    let quantityCalls = 0;
    mocks.graphql.mockImplementation(async query => {
      if (query.includes("locations(first")) return response({ data: { locations: { edges: [{ node: { id: "loc1" } }] } } });
      if (query.includes("productVariant(id:")) return response({ data: { productVariant: { inventoryItem: { id: "item1" } } } });
      if (query.includes("mutation inventorySetQuantities")) {
        if (++quantityCalls === 2) throw new Error("Offline inventory response lost");
        return response({ data: { inventorySetQuantities: { inventoryAdjustmentGroup: { createdAt: "2026-12-09" }, userErrors: [] } } });
      }
      throw new Error("Unexpected inventory operation");
    });
    const result = await action(request(["v1", "v2"].map(variantId => change("p1", "inventoryQuantity", { variantId, oldValue: "1", newValue: "2" }))));
    expect(result).toMatchObject({ success: false, status: "needs_verification", successCount: 1, errorCount: 1, unknownCount: 1 });
    expect(storedRows().map(row => row.changeSource)).toEqual(["bulk_edit", "bulk_edit_unknown"]);
    expect(result.undoChanges).toHaveLength(1);
    expect(writes()).toHaveLength(2);
  });

  it("logs run IDs, phases and counts without catalog titles, prices or submitted payloads", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mocks.graphql.mockRejectedValue(new Error("Sensitive title or price from upstream"));
      await action(request([change("p1", "title", { productTitle: "SECRET CATALOG TITLE", newValue: "SECRET NEW VALUE" })]));
      const log = JSON.stringify([...info.mock.calls, ...warn.mock.calls]);
      expect(log).toContain("offline-run");
      expect(log).toContain("shopify_outcome_unknown");
      expect(log).toContain("needs_verification");
      expect(log).not.toMatch(/SECRET|Sensitive title/);
    } finally { info.mockRestore(); warn.mockRestore(); }
  });

  it("does not create a receipt for invalid scope, malformed JSON or a free-tier limit decline", async () => {
    for (const override of [{ selection: "null" }, { changes: "{" }]) {
      const result = await action(request([change()], override));
      expect(result.success).toBe(false);
    }
    mocks.prisma.shopPlan.findUnique.mockResolvedValue({ plan: "free" });
    expect(await action(request(Array.from({ length: 16 }, (_, i) => change(`p${i}`))))).toMatchObject({ success: false, limitReached: true });
    expect(mocks.prisma.bulkEdit.create).not.toHaveBeenCalled();
    expect(mocks.graphql).not.toHaveBeenCalled();
  });

  it("preserves thrown authentication Responses for Shopify redirect/retry handling", async () => {
    const redirect = new Response(null, { status: 302, headers: { Location: "/auth" } });
    mocks.authenticate.mockRejectedValue(redirect);
    await expect(action(request())).rejects.toBe(redirect);
    expect(mocks.prisma.bulkEdit.create).not.toHaveBeenCalled();
  });

  it("reports ordinary auth errors and unreadable form bodies as not started without history or Shopify writes", async () => {
    mocks.authenticate.mockRejectedValueOnce(new Error("Offline auth error"));
    expect(await action(request())).toMatchObject({ status: "not_started", success: false, runId: null });
    expect(await action({ request: { formData: async () => { throw new Error("Offline invalid body"); } } })).toMatchObject({ status: "not_started", success: false, runId: null });
    expect(mocks.prisma.bulkEdit.create).not.toHaveBeenCalled();
    expect(mocks.graphql).not.toHaveBeenCalled();
  });

  it("reports unavailable plan validation as not started", async () => {
    mocks.prisma.shopPlan.findUnique.mockRejectedValue(new Error("Offline database error"));
    expect(await action(request())).toMatchObject({ success: false, status: "not_started", runId: null, skippedCount: 1 });
    expect(mocks.prisma.bulkEdit.create).not.toHaveBeenCalled();
    expect(mocks.graphql).not.toHaveBeenCalled();
  });
});
