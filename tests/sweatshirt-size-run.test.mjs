import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock the external boundaries only. The planner, snapshot, scope validator,
// price preflight/read-back, and route action below are the real application code.
const mocks = vi.hoisted(() => ({
  graphql: vi.fn(), authenticate: vi.fn(),
  prisma: {
    shopPlan: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    bulkEdit: { create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    priceHistory: { createMany: vi.fn() },
    $transaction: vi.fn(),
  },
}));
vi.mock("../app/shopify.server", () => ({ authenticate: { admin: mocks.authenticate } }));
vi.mock("../app/db.server", () => ({ default: mocks.prisma }));
vi.mock("@shopify/shopify-app-react-router/server", () => ({ boundary: {} }));

import { action } from "../app/routes/app.bulk-edit.jsx";
import { filterCatalog, snapshotSelection, validateReviewedScope } from "../app/lib/bulk-edit-selection.js";
import { buildSizeCatalog, sizeGroups, sizePriceProblem, sizePriceRows, sizeBatchProblem } from "../app/lib/size-pricing.js";

// These prices, names, IDs, and assortment sizes are SYNTHETIC TEST FIXTURES,
// not a merchant's catalog, requested prices, or evidence of a live-store edit.
const FIXTURE_TIERS = Object.freeze({ S: "56.00", M: "56.00", L: "56.00", XL: "57.00", "2XL": "58.00", "3XL": "60.00" });
const SIZES = Object.keys(FIXTURE_TIERS);
const COLORS = ["Black", "Sport Grey", "Navy", "Forest Green"];
const SHOP = "offline-sweatshirt-fixture.myshopify.com";
const RUN = "offline-sweatshirt-fixture-run";
const NAME = "OFFLINE FIXTURE: adult sweatshirt size tiers $56–$60";
const copy = value => structuredClone(value);
const allVariants = products => products.flatMap(product => product.variants.edges.map(({ node }) => node));
const idSet = rows => new Set(rows.map(row => row.variantId));

function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

function fixture() {
  const checkedVariants = new Set();
  const expected = new Map();
  const products = Array.from({ length: 175 }, (_, index) => {
    const adult = index < 173;
    const productId = `gid://shopify/Product/${9100000000000 + index}`;
    const title = adult ? `FIXTURE Adult Crewneck Sweatshirt ${String(index + 1).padStart(3, "0")}`
      : index === 173 ? "FIXTURE Kids Crewneck Sweatshirt" : "FIXTURE Adult Pullover Hoodie";
    const variants = COLORS.flatMap((color, colorIndex) => SIZES.map((size, sizeIndex) => {
      const id = `gid://shopify/ProductVariant/${9200000000000 + index * 100 + colorIndex * 10 + sizeIndex}`;
      const selectedOptions = [{ name: "Color", value: color }, { name: "Size", value: size }];
      if ((index + colorIndex) % 2) selectedOptions.reverse();
      const node = {
        id, title: `${color} / ${size}`, price: `${45 + sizeIndex + colorIndex}.00`,
        compareAtPrice: "70.00", sku: `FIXTURE-${index}-${colorIndex}-${size}`,
        selectedOptions,
      };
      // Three full color runs plus a partial fourth color is a normal apparel
      // assortment. 169 products have 22 selected variants; four have 20.
      // Rotate missing sizes so no single size/color can masquerade as the scope.
      const fourthColorCount = index < 169 ? 4 : 2;
      if (adult && (colorIndex < 3 || (sizeIndex + index) % SIZES.length < fourthColorCount)) {
        checkedVariants.add(id);
        expected.set(id, { productId, productTitle: title, variantTitle: node.title,
          size, color, oldPrice: node.price, target: FIXTURE_TIERS[size] });
      }
      return { node };
    }));
    return { id: productId, title, productType: index === 174 ? "Hoodie" : "Sweatshirt",
      tags: index === 173 ? ["kids", "fixture"] : ["adult", "fixture"],
      variants: { edges: variants, pageInfo: { hasNextPage: false, endCursor: null } } };
  });
  const catalog = filterCatalog(products, [
    { field: "productType", operator: "equals", value: "Sweatshirt" },
    { field: "tags", operator: "equals", value: "adult" },
  ]);
  const snapshot = snapshotSelection(catalog, new Set(catalog.rows.map(product => product.id)), checkedVariants);
  const sizeCatalog = buildSizeCatalog(snapshot.selected, snapshot.excluded);
  const modification = { field: "price", type: "by_size", sizeOptionKey: "size",
    sizePrices: Object.fromEntries(Object.entries(FIXTURE_TIERS).map(([size, price]) => [size.toLowerCase(), price])) };
  const changes = sizePriceRows(sizeCatalog, modification);
  const untouchedIds = new Set(allVariants(products).map(node => node.id).filter(id => !expected.has(id)));
  return { products: freeze(products), catalog, snapshot, sizeCatalog, modification, changes, expected, untouchedIds };
}

function request(changes, selection, editName = NAME) {
  // Constructing a Request does not send it; action is invoked in process.
  return { request: new Request("https://offline.invalid/app/bulk-edit", {
    method: "POST", body: new URLSearchParams({ intent: "execute", editName,
      changes: JSON.stringify(changes), selection: JSON.stringify(selection) }),
  }) };
}

function harness(f, { unretainedIds = new Set(), failReceipt = false,
  failCheckpointProductId = null, failFinalization = false } = {}) {
  // This independently retained store is never sourced from a mutation response.
  const live = new Map(f.products.flatMap(product => product.variants.edges.map(({ node }) =>
    [node.id, { ...copy(node), product: { id: product.id } }])));
  const initialLive = copy(live);
  const events = [];
  const emit = event => events.push({ ...copy(event), order: events.length });
  let database = { receipt: null, history: [], monthlyEdits: 0 };
  let transaction = null;
  let transactionId = 0;
  const db = () => transaction?.draft ?? database;

  mocks.authenticate.mockResolvedValue({ admin: { graphql: mocks.graphql }, session: { shop: SHOP } });
  mocks.prisma.shopPlan.findUnique.mockResolvedValue({ plan: "unlimited", monthlyEdits: 0 });
  mocks.prisma.shopPlan.create.mockImplementation(() => { throw new Error("Unexpected offline plan creation"); });
  mocks.prisma.shopPlan.update.mockImplementation(async () => {
    db().monthlyEdits += 1;
    return { plan: "unlimited", monthlyEdits: db().monthlyEdits };
  });
  mocks.prisma.bulkEdit.create.mockImplementation(async ({ data }) => {
    emit({ kind: "receipt-attempt", data });
    if (failReceipt) throw new Error("OFFLINE FIXTURE: history receipt unavailable");
    database.receipt = { id: RUN, ...copy(data) };
    expect(JSON.parse(database.receipt.changes)).toEqual(f.changes);
    emit({ kind: "receipt", data: database.receipt });
    return copy(database.receipt);
  });
  mocks.prisma.bulkEdit.update.mockImplementation(async ({ where, data }) => {
    expect(where.id).toBe(RUN);
    if (failFinalization && data.status === "completed") throw new Error("OFFLINE FIXTURE: final status unavailable");
    expect(db().receipt).not.toBeNull();
    Object.assign(db().receipt, copy(data));
    emit({ kind: "receipt-update", transactionId: transaction?.id, data });
    return copy(db().receipt);
  });
  mocks.prisma.bulkEdit.updateMany.mockImplementation(async ({ data }) => {
    Object.assign(db().receipt, copy(data));
    return { count: 1 };
  });
  mocks.prisma.priceHistory.createMany.mockImplementation(async ({ data }) => {
    expect(transaction, "product history belongs in the receipt heartbeat transaction").not.toBeNull();
    if (data.some(row => row.productId === failCheckpointProductId)) throw new Error("OFFLINE FIXTURE: checkpoint unavailable");
    db().history.push(...copy(data));
    transaction.rows.push(...copy(data));
    emit({ kind: "history-stage", transactionId: transaction.id, data });
    return { count: data.length };
  });
  mocks.prisma.$transaction.mockImplementation(async callback => {
    expect(transaction, "no nested mock transactions").toBeNull();
    const current = { id: ++transactionId, draft: copy(database), rows: [] };
    transaction = current;
    try {
      const result = await callback(mocks.prisma);
      database = current.draft;
      emit({ kind: current.rows.length ? "checkpoint" : "finalization", transactionId: current.id,
        rows: current.rows, status: database.receipt.status });
      return result;
    } catch (error) {
      emit({ kind: "rollback", transactionId: current.id });
      throw error;
    } finally {
      transaction = null;
    }
  });

  const response = value => ({ json: async () => copy(value) });
  mocks.graphql.mockImplementation(async (query, { variables } = {}) => {
    // A persisted complete receipt must precede even the first preflight query.
    expect(database.receipt?.status).toBe("processing");
    expect(database.receipt?.id).toBe(RUN);
    if (/query\s+(VariantPricesBefore|VerifyVariantPrices)\b/.test(query)) {
      const kind = /VerifyVariantPrices/.test(query) ? "verify" : "preflight";
      expect(query).toMatch(/nodes\(ids:\s*\$ids\)/);
      expect(query).not.toMatch(/\bvariants\s*\(/);
      expect(variables.ids.length).toBeGreaterThan(0);
      expect(variables.ids.length).toBeLessThanOrEqual(250);
      for (const id of variables.ids) expect(f.expected.has(id), `unselected read ${id}`).toBe(true);
      // Reverse node order to exercise exact ID/owner matching, not positional
      // matching. Always serialize a fresh read of retained state, never an echo.
      const nodes = variables.ids.map(id => copy(live.get(id))).reverse();
      emit({ kind, ids: variables.ids, nodes });
      return response({ data: { nodes } });
    }
    if (/mutation\s+productVariantsBulkUpdate\b/.test(query)) {
      expect(variables.variants.length).toBeLessThanOrEqual(250);
      for (const input of variables.variants) {
        const expected = f.expected.get(input.id);
        expect(expected, `unselected write ${input.id}`).toBeDefined();
        expect(variables.productId).toBe(expected.productId);
        expect(input).toEqual({ id: input.id, price: expected.target });
        if (!unretainedIds.has(input.id)) live.get(input.id).price = input.price;
      }
      emit({ kind: "mutation", productId: variables.productId, inputs: variables.variants });
      // Even deliberately unretained prices are echoed as accepted. A route
      // trusting this instead of the subsequent query must fail this regression.
      return response({ data: { productVariantsBulkUpdate: { product: { id: variables.productId },
        productVariants: variables.variants, userErrors: [] } } });
    }
    throw new Error(`Unexpected OFFLINE FIXTURE Shopify operation: ${query}`);
  });
  return { live, initialLive, events, get database() { return database; } };
}

function assertUntouched(f, h) {
  for (const id of f.untouchedIds) expect(h.live.get(id), `excluded fixture ${id}`).toEqual(h.initialLive.get(id));
}

function assertCheckpointsPrecedeNextProduct(h) {
  const checkpoints = h.events.filter(event => event.kind === "checkpoint");
  for (const checkpoint of checkpoints) {
    expect(checkpoint.status).toBe("processing");
    const productIds = new Set(checkpoint.rows.map(row => row.productId));
    expect(productIds.size).toBe(1);
    const [productId] = productIds;
    const stages = h.events.filter(event => event.transactionId === checkpoint.transactionId);
    expect(stages.some(event => event.kind === "history-stage")).toBe(true);
    expect(stages.some(event => event.kind === "receipt-update" && event.data.status === "processing"
      && event.data.updatedAt instanceof Date)).toBe(true);
    const productOperations = h.events.filter(event =>
      event.productId === productId || event.ids?.some(id => h.live.get(id).product.id === productId));
    expect(productOperations.length).toBeGreaterThan(0);
    expect(productOperations.every(event => event.order < checkpoint.order)).toBe(true);
  }
  const firstSeen = new Set();
  let previousProduct;
  for (const event of h.events.filter(event => ["preflight", "mutation", "verify"].includes(event.kind))) {
    const productId = event.productId ?? h.live.get(event.ids[0]).product.id;
    if (!firstSeen.has(productId)) {
      if (previousProduct) expect(checkpoints.some(checkpoint => checkpoint.order < event.order
        && checkpoint.rows.some(row => row.productId === previousProduct)), "previous product durably checkpointed before next request").toBe(true);
      firstSeen.add(productId);
      previousProduct = productId;
    }
  }
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Network forbidden in offline sweatshirt regression"); }));
});
afterEach(() => vi.unstubAllGlobals());

describe("durable OFFLINE adult sweatshirt size run: 173 products / 3,798 selected variants", () => {
  it("plans all synthetic $56–$60 size tiers through the actual filtered snapshot, across colors", () => {
    const f = fixture();
    expect(f.catalog.rows).toHaveLength(173);
    expect(f.snapshot.selected).toHaveLength(173);
    expect(f.snapshot.count).toBe(3798);
    expect(f.snapshot.scope.products).toHaveLength(173);
    expect(f.snapshot.scope.products.reduce((sum, product) => sum + product.variantIds.length, 0)).toBe(3798);
    expect(f.snapshot.excluded.size).toBe(354);
    expect(f.sizeCatalog.total).toBe(3798);
    expect(f.sizeCatalog.defaultKey).toBe("size");
    expect(sizePriceProblem(f.sizeCatalog, f.modification)).toBeNull();
    expect(sizeBatchProblem(f.changes)).toBeNull();
    expect(validateReviewedScope(f.snapshot.scope, f.changes)).toBe(true);
    expect(f.changes).toHaveLength(3798);
    expect(idSet(f.changes)).toEqual(new Set(f.expected.keys()));
    const groups = sizeGroups(f.sizeCatalog, "size");
    expect(new Set(groups.map(group => group.label))).toEqual(new Set(SIZES));
    for (const size of SIZES) {
      const expected = [...f.expected.values()].filter(row => row.size === size);
      expect(groups.find(group => group.label === size).count).toBe(expected.length);
      expect(new Set(expected.map(row => row.color))).toEqual(new Set(COLORS));
    }
    for (const row of f.changes) {
      const expected = f.expected.get(row.variantId);
      expect(row).toEqual({ productId: expected.productId, productTitle: expected.productTitle,
        variantId: row.variantId, variantTitle: expected.variantTitle, field: "price",
        oldValue: expected.oldPrice, newValue: expected.target, modificationType: "by_size",
        sizeOption: { name: "Size", value: expected.size } });
    }
    expect(sizePriceRows(f.sizeCatalog, f.modification)).toEqual(f.changes);
  });

  it("confirms the full run only from fresh retained-price reads and checkpoints every product's saved outcomes", async () => {
    const f = fixture();
    const before = JSON.stringify(f.products);
    const h = harness(f);
    const result = await action(request(f.changes, f.snapshot.scope));
    expect(result).toMatchObject({ success: true, runId: RUN, status: "completed", persistedStatus: "completed",
      successCount: 3798, errorCount: 0, unknownCount: 0, skippedCount: 0, totalProducts: 173 });
    expect(result.historyWarning).toBeFalsy();
    expect(h.database.receipt).toMatchObject({ id: RUN, shop: SHOP, name: NAME, status: "completed", productCount: 173 });
    expect(JSON.parse(h.database.receipt.changes)).toEqual(f.changes); // no 1,000-row preview truncation
    expect(h.events.find(event => event.kind === "receipt").order).toBeLessThan(
      h.events.find(event => ["preflight", "mutation", "verify"].includes(event.kind)).order);
    for (const kind of ["preflight", "verify"]) {
      const ids = h.events.filter(event => event.kind === kind).flatMap(event => event.ids);
      expect(new Set(ids)).toEqual(new Set(f.expected.keys()));
    }
    const written = h.events.filter(event => event.kind === "mutation").flatMap(event => event.inputs.map(input => input.id));
    expect(new Set(written)).toEqual(new Set(f.expected.keys()));
    expect(written.length).toBe(new Set(written).size); // no implicit mutation retry
    const verified = new Set();
    for (const event of h.events) {
      if (event.kind === "verify") {
        for (const node of event.nodes) {
          expect(node.price).toBe(f.expected.get(node.id).target);
          expect(h.events.some(write => write.kind === "mutation" && write.order < event.order
            && write.inputs.some(input => input.id === node.id))).toBe(true);
          verified.add(node.id);
        }
      }
      if (event.kind === "history-stage") for (const row of event.data) expect(verified.has(row.variantId)).toBe(true);
    }
    expect(h.database.history).toHaveLength(3798);
    expect(idSet(h.database.history)).toEqual(new Set(f.expected.keys()));
    for (const row of h.database.history) {
      const expected = f.expected.get(row.variantId);
      expect(row).toMatchObject({ shop: SHOP, bulkEditId: RUN, bulkEditName: NAME,
        productId: expected.productId, changeType: "price", changeSource: "bulk_edit",
        oldPrice: expected.oldPrice, newPrice: expected.target });
      expect(h.live.get(row.variantId)).toEqual({ ...h.initialLive.get(row.variantId), price: expected.target });
    }
    expect(result.undoChanges).toHaveLength(3798);
    for (const row of result.undoChanges) expect(row).toMatchObject({ oldValue: f.expected.get(row.variantId).oldPrice,
      newValue: f.expected.get(row.variantId).target, field: "price" });
    assertCheckpointsPrecedeNextProduct(h);
    expect(new Set(h.events.filter(event => event.kind === "checkpoint").flatMap(event => event.rows.map(row => row.productId))).size).toBe(173);
    expect(h.events.filter(event => event.kind === "finalization").at(-1).status).toBe("completed");
    assertUntouched(f, h);
    expect(JSON.stringify(f.products)).toBe(before);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not call accepted-but-unretained prices saved, while preserving confirmed products and undo/history", async () => {
    const f = fixture();
    const badProduct = f.snapshot.scope.products[86];
    const badIds = new Set(badProduct.variantIds);
    const h = harness(f, { unretainedIds: badIds });
    const result = await action(request(f.changes, f.snapshot.scope));
    expect(result).toMatchObject({ success: false, status: "needs_verification", persistedStatus: "needs_verification",
      successCount: f.changes.length - badIds.size, errorCount: badIds.size, unknownCount: badIds.size,
      skippedCount: 0, totalProducts: 173 });
    expect(result.errors.flatMap(error => error.errors).join(" ")).toMatch(/saved state could not be verified.*saved by-size price/);
    expect(h.database.receipt.status).toBe("needs_verification");
    expect(h.database.history).toHaveLength(3798);
    for (const row of h.database.history) {
      expect(row.changeSource).toBe(badIds.has(row.variantId) ? "bulk_edit_unverified" : "bulk_edit");
      expect(h.live.get(row.variantId).price).toBe(badIds.has(row.variantId)
        ? f.expected.get(row.variantId).oldPrice : f.expected.get(row.variantId).target);
    }
    const claimedSaved = h.database.history.filter(row => row.changeSource === "bulk_edit");
    expect(claimedSaved.every(row => !badIds.has(row.variantId))).toBe(true);
    expect(claimedSaved).toHaveLength(result.successCount);
    expect(result.undoChanges.filter(row => badIds.has(row.variantId))).toHaveLength(badIds.size);
    const badMutations = h.events.filter(event => event.kind === "mutation" && event.productId === badProduct.id)
      .flatMap(event => event.inputs.map(input => input.id));
    expect(new Set(badMutations)).toEqual(badIds);
    expect(badMutations.length).toBe(badIds.size); // no automatic retry of an accepted write
    expect(h.events.some(event => event.kind === "verify" && event.ids.some(id => badIds.has(id)))).toBe(true);
    assertCheckpointsPrecedeNextProduct(h);
    assertUntouched(f, h);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fails closed before any Shopify operation when the durable full-plan receipt cannot be created", async () => {
    const f = fixture();
    const h = harness(f, { failReceipt: true });
    const result = await action(request(f.changes, f.snapshot.scope));
    expect(result).toMatchObject({ success: false, runId: null, status: "history_error", successCount: 0,
      skippedCount: 3798, undoChanges: [] });
    expect(result.historyWarning).toMatch(/Nothing was applied.*receipt/i);
    expect(mocks.graphql).not.toHaveBeenCalled();
    expect(h.database.receipt).toBeNull();
    expect(h.database.history).toEqual([]);
    expect(h.live).toEqual(h.initialLive);
  });

  it("stops before the next product if an atomic history checkpoint fails and retains the full receipt", async () => {
    const f = fixture();
    const [first, second] = f.snapshot.scope.products;
    const h = harness(f, { failCheckpointProductId: second.id });
    const result = await action(request(f.changes, f.snapshot.scope));
    expect(result).toMatchObject({ success: false, status: "history_error", persistedStatus: "history_error",
      skippedCount: f.changes.length - first.variantIds.length - second.variantIds.length });
    expect(result.historyWarning).toMatch(/stopped.*history.*may already be applied/i);
    expect(h.database.receipt.status).toBe("history_error");
    expect(JSON.parse(h.database.receipt.changes)).toEqual(f.changes);
    expect(idSet(h.database.history)).toEqual(new Set(first.variantIds));
    const attemptedProducts = new Set(h.events.filter(event => event.kind === "mutation").map(event => event.productId));
    expect(attemptedProducts).toEqual(new Set([first.id, second.id]));
    const readProducts = new Set(h.events.filter(event => event.ids).flatMap(event => event.ids.map(id => h.live.get(id).product.id)));
    expect(readProducts).toEqual(attemptedProducts);
    for (const product of f.snapshot.scope.products.slice(2)) for (const id of product.variantIds) {
      expect(h.live.get(id)).toEqual(h.initialLive.get(id));
    }
    expect(h.events.some(event => event.kind === "rollback")).toBe(true);
    assertCheckpointsPrecedeNextProduct(h);
    assertUntouched(f, h);
  });

  it("does not report completion when final history status persistence fails after verified writes", async () => {
    const f = fixture();
    const h = harness(f, { failFinalization: true });
    const result = await action(request(f.changes, f.snapshot.scope));
    expect(result).toMatchObject({ success: false, status: "history_error", persistedStatus: "history_error",
      successCount: 3798, errorCount: 0, skippedCount: 0 });
    expect(result.historyWarning).toMatch(/final history status could not be saved/i);
    expect(h.database.receipt.status).toBe("history_error");
    expect(h.database.history).toHaveLength(3798);
    expect(h.database.history.every(row => row.changeSource === "bulk_edit")).toBe(true);
    for (const [id, expected] of f.expected) expect(h.live.get(id).price).toBe(expected.target);
    assertUntouched(f, h);
  });

  it.each(["excluded adult sibling", "kids sweatshirt", "hoodie"])("rejects a forged %s row at the real route scope boundary", async kind => {
    const f = fixture();
    const h = harness(f);
    const excludedId = kind === "excluded adult sibling" ? [...f.snapshot.excluded][0]
      : f.products[kind === "kids sweatshirt" ? 173 : 174].variants.edges[0].node.id;
    const node = h.live.get(excludedId);
    const forged = { ...f.changes[0], productId: node.product.id, variantId: excludedId,
      oldValue: node.price, newValue: "56.00", sizeOption: { name: "Size", value: "S" } };
    const result = await action(request([...f.changes, forged], f.snapshot.scope));
    expect(result).toMatchObject({ success: false, successCount: 0, undoChanges: [] });
    expect(mocks.graphql).not.toHaveBeenCalled();
    expect(mocks.prisma.bulkEdit.create).not.toHaveBeenCalled();
    expect(h.live).toEqual(h.initialLive);
  });
});
