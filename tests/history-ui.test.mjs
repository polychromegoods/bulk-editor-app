import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import TestRenderer, { act } from "react-test-renderer";
import { historyRunState, historyRunUndoError, isHistoryDetailConfirmed, isHistoryDetailUnverified, isHistoryRunActionable, STALE_PROCESSING_MS } from "../app/lib/history-runs.js";
import { encodeVariantTitle } from "../app/lib/variant-title.js";
import { encodeInventoryValue } from "../app/lib/variant-inventory.js";

const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(), admin: { graphql: vi.fn() },
  prisma: {
    bulkEdit: { findMany: vi.fn(), findFirst: vi.fn() },
    priceHistory: { findMany: vi.fn(), count: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
    $queryRawUnsafe: vi.fn(),
  },
  loader: null,
  fetcher: { state: "idle", data: null, submit: vi.fn() },
  navigate: vi.fn(),
  revalidator: { state: "idle", revalidate: vi.fn() },
  shopify: { toast: { show: vi.fn() } },
}));
vi.mock("../app/shopify.server", () => ({ authenticate: { admin: mocks.authenticate } }));
vi.mock("../app/db.server", () => ({ default: mocks.prisma }));
vi.mock("@shopify/shopify-app-react-router/server", () => ({ boundary: {} }));
vi.mock("@shopify/app-bridge-react", () => ({ useAppBridge: () => mocks.shopify }));
vi.mock("react-router", async (importOriginal) => ({
  ...await importOriginal(),
  useLoaderData: () => mocks.loader,
  useFetcher: () => mocks.fetcher,
  useNavigate: () => mocks.navigate,
  useRevalidator: () => mocks.revalidator,
}));
import HistoryPage, { loader, action } from "../app/routes/app.history.jsx";

const shop = "offline.myshopify.com";
const now = new Date("2026-12-09T23:00:00.000Z");
const runHeaderSelect = { id: true, name: true, status: true, createdAt: true, updatedAt: true, productCount: true };
const header = (status = "completed", extra = {}) => ({
  id: "run1", shop, name: "Winter update", status, productCount: 800,
  // This is a preview snapshot, never an exact run-result count.
  changes: JSON.stringify([{ productTitle: "Mug" }]),
  createdAt: now.toISOString(), updatedAt: now.toISOString(), ...extra,
});
const entry = (extra = {}) => ({
  id: "detail1", shop, bulkEditId: "run1", bulkEditName: "Winter update",
  productId: "p1", variantId: "v1", productTitle: "Mug", variantTitle: "Default",
  changeType: "price", changeSource: "bulk_edit", oldPrice: "10.00", newPrice: "12.00",
  createdAt: now.toISOString(), ...extra,
});
const data = (extra = {}) => ({
  history: [], totalCount: 0, page: 1, totalPages: 0, search: "", source: "", bulkEdits: [],
  stats: { totalChanges: 0, decreaseCount: 0, increaseCount: 0, totalSaved: "0.00", totalIncreased: "0.00", failedCount: 0 },
  ...extra,
});
const getRequest = (query = "") => ({ request: new Request(`https://offline.invalid/app/history${query}`) });
const undoRequest = (bulkEditId = "run1") => ({ request: new Request("https://offline.invalid/app/history", {
  method: "POST", body: new URLSearchParams({ intent: "revert_run", bulkEditId }),
}) });
let mounted;
function render(extra = {}) {
  mocks.loader = data(extra);
  return renderToStaticMarkup(React.createElement(HistoryPage));
}
function mount(extra = {}) {
  mocks.loader = data(extra);
  act(() => { mounted = TestRenderer.create(React.createElement(HistoryPage)); });
  return mounted.root;
}
function text(node) { return node.children.map(child => typeof child === "string" ? child : text(child)).join(""); }

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(now);
  global.React = React;
  mocks.authenticate.mockResolvedValue({ admin: mocks.admin, session: { shop } });
  mocks.prisma.bulkEdit.findMany.mockResolvedValue([]);
  mocks.prisma.bulkEdit.findFirst.mockResolvedValue(header());
  mocks.prisma.priceHistory.findMany.mockResolvedValue([]);
  mocks.prisma.priceHistory.count.mockResolvedValue(0);
  mocks.prisma.priceHistory.create.mockResolvedValue({ id: "undo1" });
  mocks.prisma.$queryRawUnsafe.mockResolvedValue([{ decrease_count: 0, increase_count: 0, total_saved: 0, total_increased: 0 }]);
  mocks.fetcher.state = "idle";
  mocks.fetcher.data = null;
  mocks.revalidator.state = "idle";
});
afterEach(() => {
  if (mounted) act(() => mounted.unmount());
  mounted = undefined;
  vi.useRealTimers();
});

describe("run-state contract", () => {
  it.each([
    ["processing", "Processing / outcome unconfirmed", false],
    ["completed", "Completed", true],
    ["partial", "Partial", true],
    ["failed", "Failed", false],
    ["needs_verification", "Needs verification / outcome unconfirmed", false],
    ["history_error", "History incomplete / outcome unconfirmed", false],
    ["unrecognized", "Outcome unconfirmed", false],
    [null, "Outcome unconfirmed", false],
  ])("labels %s without inventing counts", (status, label, allowed) => {
    expect(historyRunState(header(status)).label).toBe(label);
    expect(isHistoryRunActionable(header(status))).toBe(allowed);
    expect(historyRunUndoError(header(status)) === null).toBe(allowed);
  });

  it("keeps missing headers unconfirmed and blocked", () => {
    expect(historyRunState(null).label).toBe("Outcome unconfirmed");
    expect(isHistoryRunActionable(null)).toBe(false);
  });

  it("warns explicitly that verification targets are not confirmed results", () => {
    const state = historyRunState(header("needs_verification"));
    expect(state.tone).toBe("warning");
    expect(state.guidance).toContain("reviewed values, not confirmed results");
    expect(state.guidance).toContain("Undo and clone are unavailable");
    expect(state.guidance).toContain("do not re-run this edit automatically");
  });

  it.each(["bulk_edit_unknown", "bulk_edit_unverified"])("does not classify %s targets as confirmed detail", changeSource => {
    expect(isHistoryDetailUnverified(entry({ changeSource }))).toBe(true);
    expect(isHistoryDetailConfirmed(entry({ changeSource }))).toBe(false);
    expect(isHistoryDetailConfirmed(entry({ changeSource: "bulk_edit_failed" }))).toBe(false);
    expect(isHistoryDetailConfirmed(entry())).toBe(true);
  });

  it("uses last update for stale processing, never claims the backend stopped", () => {
    const stale = historyRunState(header("processing", { updatedAt: new Date(now.getTime() - STALE_PROCESSING_MS).toISOString() }));
    expect(stale.stale).toBe(true);
    expect(stale.guidance).toContain("does not mean the backend stopped");
    expect(stale.guidance).toContain("Do not re-run this edit automatically");
    expect(historyRunState(header("processing", { createdAt: "2020-01-01", updatedAt: now.toISOString() })).stale).toBe(false);
    expect(historyRunState(header("processing", { createdAt: "invalid", updatedAt: "invalid" })).stale).toBe(false);
  });
});

describe("history loader (mock database only)", () => {
  it("loads header-only processing runs independently from empty saved detail", async () => {
    mocks.prisma.bulkEdit.findMany.mockResolvedValue([header("processing")]);
    const result = await loader(getRequest());
    expect(result.bulkEdits).toEqual([header("processing")]);
    expect(result.history).toEqual([]);
    expect(result.totalCount).toBe(0);
    expect(mocks.prisma.bulkEdit.findMany).toHaveBeenCalledWith({ where: { shop }, orderBy: { createdAt: "desc" }, take: 50, select: runHeaderSelect });
    expect(mocks.admin.graphql).not.toHaveBeenCalled();
  });

  it.each([
    ["?search=mUg", { productTitle: { contains: "mUg", mode: "insensitive" } }],
    ["?source=bulk_edit_failed", { changeSource: "bulk_edit_failed" }],
    ["?source=bulk_edit_unknown", { changeSource: "bulk_edit_unknown" }],
    ["?search=Mug&source=bulk_edit_unverified&page=2", { productTitle: { contains: "Mug", mode: "insensitive" }, changeSource: "bulk_edit_unverified" }],
  ])("matches run headers using all filtered detail, not the current detail page: %s", async (query, filters) => {
    mocks.prisma.priceHistory.findMany.mockImplementation(async args => args.distinct ? [{ bulkEditId: "matching-run" }] : []);
    await loader(getRequest(query));
    expect(mocks.prisma.priceHistory.findMany).toHaveBeenCalledWith({
      where: { shop, ...filters, bulkEditId: { not: null } }, select: { bulkEditId: true }, distinct: ["bulkEditId"],
    });
    expect(mocks.prisma.bulkEdit.findMany).toHaveBeenCalledWith({
      where: { shop, id: { in: ["matching-run"] } }, orderBy: { createdAt: "desc" }, take: 50, select: runHeaderSelect,
    });
    expect(mocks.prisma.priceHistory.findMany).toHaveBeenCalledWith({
      where: { shop, ...filters }, orderBy: { createdAt: "desc" }, skip: query.includes("page=2") ? 50 : 0, take: 50,
    });
    expect(mocks.prisma.priceHistory.count).toHaveBeenCalledWith({ where: { shop, ...filters } });
  });

  it("does not show unrelated or header-only runs when filters have no matching detail", async () => {
    await loader(getRequest("?search=Absent"));
    expect(mocks.prisma.bulkEdit.findMany).toHaveBeenCalledWith({ where: { shop, id: { in: [] } }, orderBy: { createdAt: "desc" }, take: 50, select: runHeaderSelect });
  });

  it("fetches headers for older detail without adding them to the recent section", async () => {
    mocks.prisma.priceHistory.findMany.mockResolvedValue([entry({ bulkEditId: "old" })]);
    mocks.prisma.bulkEdit.findMany.mockResolvedValueOnce([header()]).mockResolvedValueOnce([header("processing", { id: "old" })]);
    const result = await loader(getRequest("?page=3"));
    expect(result.bulkEdits).toHaveLength(1);
    expect(result.historyRunHeaders).toHaveLength(2);
    expect(mocks.prisma.bulkEdit.findMany).toHaveBeenLastCalledWith({ where: { shop, id: { in: ["old"] } }, select: runHeaderSelect });
    expect(mocks.prisma.priceHistory.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 100, take: 50 }));
    for (const [query] of mocks.prisma.bulkEdit.findMany.mock.calls) expect(query.select).toEqual(runHeaderSelect);
  });

  it.each(["0", "-1", "oops", "1.5", "Infinity"])("sanitizes invalid page %s", async page => {
    const result = await loader(getRequest(`?page=${page}`));
    expect(result.page).toBe(1);
    expect(mocks.prisma.priceHistory.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 0 }));
  });

  it("excludes both ambiguous sources from successful price aggregate SQL", async () => {
    const result = await loader(getRequest());
    const [sql, boundShop] = mocks.prisma.$queryRawUnsafe.mock.calls[0];
    expect(sql).toContain("NOT IN ('bulk_edit_failed', 'bulk_edit_unknown', 'bulk_edit_unverified')");
    expect(boundShop).toBe(shop);
    expect(result.stats).toMatchObject({ decreaseCount: 0, increaseCount: 0, totalSaved: "0.00", totalIncreased: "0.00" });
  });

  it("does not fabricate exact price aggregates after an aggregate failure", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.prisma.priceHistory.count.mockResolvedValue(8);
    mocks.prisma.$queryRawUnsafe.mockRejectedValue(new Error("offline aggregate failure"));
    const result = await loader(getRequest());
    expect(result.stats).toBeNull();
    expect(result.totalCount).toBe(8);
    expect(mocks.prisma.$queryRawUnsafe.mock.calls[0][0]).toContain("NOT IN ('bulk_edit_failed', 'bulk_edit_unknown', 'bulk_edit_unverified')");
    log.mockRestore();
  });
});

describe("history UI", () => {
  it.each(["processing", "completed", "partial", "failed", "needs_verification", "history_error", "unknown"])("shows %s header before empty detail with no invented outcome counts", status => {
    const html = render({ bulkEdits: [header(status)] });
    expect(html).toContain('heading="Recent bulk edits"');
    expect(html.indexOf("Winter update")).toBeLessThan(html.indexOf('heading="Saved change detail"'));
    expect(html).toContain(historyRunState(header(status)).label);
    expect(html).not.toContain("800");
    expect(html).not.toContain("0 changes");
    expect(html).not.toContain("Undo Run");
    expect(html).not.toContain("Clone");
    expect(html).not.toContain("No price changes recorded yet");
  });

  it.each(["processing", "needs_verification", "history_error", "failed", "unknown"])("blocks Clone and Undo even with saved successful detail for %s", status => {
    const html = render({ bulkEdits: [header(status)], history: [entry()], totalCount: 1 });
    expect(html).not.toContain("Undo Run");
    expect(html).not.toContain("Clone");
    expect(html).toContain("1 confirmed row");
    expect(html).toContain("saved rows on this page");
  });

  it("blocks prior detail with missing header, preserves it for inspection", () => {
    const html = render({ history: [entry()], totalCount: 1 });
    expect(html).toContain("Winter update");
    expect(html).toContain("Outcome unconfirmed");
    expect(html).not.toContain("Undo Run");
    expect(html).not.toContain("Clone");
  });

  it("shows exact run IDs alongside same-name recent headers and saved detail", () => {
    const root = mount({ bulkEdits: [header(), header("needs_verification", { id: "run2" })], history: [entry()] });
    const articles = root.findAllByType("article");
    expect(text(articles[0])).toContain("Run ID: run1");
    expect(text(articles[1])).toContain("Run ID: run2");
    expect(root.findAllByType("code").map(node => text(node))).toEqual(["run1", "run2", "run1"]);
  });

  it.each(["bulk_edit_unknown", "bulk_edit_unverified"])("labels %s cells as reviewed targets without claiming applied results", changeSource => {
    const root = mount({ bulkEdits: [header()], history: [entry({ changeSource })] });
    expect(text(root)).not.toContain("confirmed row");
    expect(text(root)).not.toContain("Saved-row net:");
    expect(root.findAllByType("button").map(button => text(button))).not.toContain("Undo Run");
    expect(root.findAllByType("button").map(button => text(button))).not.toContain("Clone");
    act(() => root.findAllByType("button").find(button => button.props["aria-expanded"] === false).props.onClick());
    const row = root.findByType("tbody").findByType("tr");
    const cells = row.findAllByType("td");
    expect(text(cells[4])).toContain("$12.00Reviewed target — not confirmed");
    expect(text(cells[5]).toLowerCase()).toContain("needs verification");
    expect(text(cells[5])).not.toContain("2.00");
    expect(text(row)).not.toContain("Applied");
    if (changeSource === "bulk_edit_unknown") expect(text(cells[5])).toContain("Outcome unknown");
  });

  it("counts and nets only confirmed rows when both ambiguous sources are mixed in", () => {
    const html = render({ bulkEdits: [header("partial")], history: [
      entry(),
      entry({ id: "unknown", changeSource: "bulk_edit_unknown", newPrice: "1000.00" }),
      entry({ id: "unverified", changeSource: "bulk_edit_unverified", newPrice: "2000.00" }),
      entry({ id: "failed", changeSource: "bulk_edit_failed", newPrice: "3000.00" }),
    ] });
    expect(html).toContain("1 confirmed row");
    expect(html).toContain("2 needs verification");
    expect(html).toContain("1 failed row");
    expect(html).toContain("Saved-row net: +2.00");
  });

  it.each(["bulk_edit_unknown", "bulk_edit_unverified"])("offers and preserves the %s source filter", changeSource => {
    const root = mount({ search: "mUg" });
    const select = root.findByType("select");
    const option = select.findAllByType("option").find(node => node.props.value === changeSource);
    expect(text(option)).toContain("Verification");
    act(() => select.props.onChange({ target: { value: changeSource } }));
    expect(mocks.navigate).toHaveBeenCalledWith(`/app/history?search=mUg&source=${changeSource}`);
  });

  it("honors older processing headers fetched separately from recent runs", () => {
    const html = render({ history: [entry({ bulkEditId: "old" })], historyRunHeaders: [header("processing", { id: "old" })] });
    expect(html).toContain("Processing / outcome unconfirmed");
    expect(html).not.toContain("Undo Run");
  });

  it.each(["completed", "partial"])("allows existing detail actions only for a finalized %s header", status => {
    const root = mount({ history: [entry()], bulkEdits: [header(status)], totalCount: 1 });
    const buttons = root.findAllByType("button");
    act(() => buttons.find(button => text(button) === "Clone").props.onClick());
    expect(mocks.navigate).toHaveBeenCalledWith("/app/bulk-edit?clone=run1");
    act(() => buttons.find(button => text(button) === "Undo Run").props.onClick());
    expect(mocks.fetcher.submit).toHaveBeenCalledWith({ intent: "revert_run", bulkEditId: "run1" }, { method: "POST" });
  });

  it("explains filtered-out header-only runs and preserves filters during paging", () => {
    const root = mount({ search: "Mug", source: "bulk_edit_failed", page: 2, totalPages: 3 });
    expect(text(root)).toContain("header-only runs cannot be matched and are hidden");
    act(() => root.findAllByType("button").find(button => text(button).includes("Next")).props.onClick());
    expect(mocks.navigate).toHaveBeenCalledWith("/app/history?page=3&search=Mug&source=bulk_edit_failed");
    act(() => root.findAllByType("button").find(button => text(button).includes("Previous")).props.onClick());
    expect(mocks.navigate).toHaveBeenLastCalledWith("/app/history?page=1&search=Mug&source=bulk_edit_failed");
  });

  it("refreshes explicitly without submitting a retry or mutating products", () => {
    const root = mount({ bulkEdits: [header("processing", { updatedAt: "2026-12-01T00:00:00Z" })] });
    expect(text(root)).toContain("does not mean the backend stopped");
    act(() => root.findAllByType("button").find(button => text(button) === "Refresh history").props.onClick());
    expect(mocks.revalidator.revalidate).toHaveBeenCalledOnce();
    expect(mocks.fetcher.submit).not.toHaveBeenCalled();
    expect(mocks.admin.graphql).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not interpret a paginated subset or truncated preview as a full run count", () => {
    const html = render({ history: [entry(), entry({ id: "detail2", productId: "p2", productTitle: "Mug" })], bulkEdits: [header()], totalCount: 900, page: 1, totalPages: 18 });
    expect(html).toContain("2 confirmed rows");
    expect(html).toContain("2 product");
    expect(html).toContain("saved rows on this page");
    expect(html).not.toContain("800");
    expect(html).not.toContain("900 changes");
    expect(html).not.toContain("Bulk Edits</div>");
  });
});

describe("server-side Undo guard", () => {
  it.each(["processing", "needs_verification", "history_error", "failed", "unknown", null])("rejects %s before reading detail or touching Shopify", async status => {
    mocks.prisma.bulkEdit.findFirst.mockResolvedValue(header(status));
    const result = await action(undoRequest());
    expect(result.success).toBe(false);
    expect(result.error).toContain("Undo is unavailable");
    expect(mocks.prisma.bulkEdit.findFirst).toHaveBeenCalledWith({ where: { id: "run1", shop } });
    expect(mocks.prisma.priceHistory.findMany).not.toHaveBeenCalled();
    expect(mocks.admin.graphql).not.toHaveBeenCalled();
    expect(mocks.prisma.priceHistory.create).not.toHaveBeenCalled();
  });

  it("rejects missing or cross-shop headers", async () => {
    mocks.prisma.bulkEdit.findFirst.mockResolvedValue(null);
    const result = await action(undoRequest());
    expect(result.success).toBe(false);
    expect(mocks.admin.graphql).not.toHaveBeenCalled();
  });

  it.each(["bulk_edit_unknown", "bulk_edit_unverified"])("never undoes %s even under a completed header", async changeSource => {
    // Deliberately return an excluded row as defense in depth against stale results.
    mocks.prisma.priceHistory.findMany.mockResolvedValue([entry({ changeSource })]);
    const result = await action(undoRequest());
    expect(result).toEqual({ success: false, error: "No changes found for this run" });
    expect(mocks.admin.graphql).not.toHaveBeenCalled();
    expect(mocks.prisma.priceHistory.create).not.toHaveBeenCalled();
  });

  it("only undoes confirmed detail in a mixed partial run", async () => {
    mocks.prisma.bulkEdit.findFirst.mockResolvedValue(header("partial"));
    mocks.prisma.priceHistory.findMany.mockResolvedValue([
      entry(),
      entry({ id: "unknown", variantId: "v2", changeSource: "bulk_edit_unknown" }),
      entry({ id: "unverified", variantId: "v3", changeSource: "bulk_edit_unverified" }),
    ]);
    mocks.admin.graphql.mockResolvedValue({ json: async () => ({ data: { productVariantsBulkUpdate: { userErrors: [] } } }) });
    const result = await action(undoRequest());
    expect(result).toMatchObject({ success: true, successCount: 1, errorCount: 0 });
    expect(mocks.admin.graphql).toHaveBeenCalledOnce();
    expect(mocks.admin.graphql.mock.calls[0][1].variables.variants).toEqual([{ id: "v1", price: "10.00" }]);
    expect(mocks.prisma.priceHistory.create).toHaveBeenCalledOnce();
  });

  it.each(["completed", "partial"])("permits %s to look up saved undo detail", async status => {
    mocks.prisma.bulkEdit.findFirst.mockResolvedValue(header(status));
    const result = await action(undoRequest());
    expect(result.error).toBe("No changes found for this run");
    expect(mocks.prisma.priceHistory.findMany).toHaveBeenCalledWith({
      where: { shop, bulkEditId: "run1", changeSource: { notIn: ["manual_revert", "bulk_edit_failed", "bulk_edit_unknown", "bulk_edit_unverified"] } }, orderBy: { createdAt: "desc" },
    });
    expect(mocks.admin.graphql).not.toHaveBeenCalled();
  });
});

describe("finalized-header Undo snapshots", () => {
  const variant = (title = "15 oz", cost = "2.00", value = 1.25, unit = "KILOGRAMS") => ({
    id: "v1", title, product: { id: "p1" }, selectedOptions: [{ name: "Size", value: title }],
    inventoryItem: { id: "i1", unitCost: { amount: cost, currencyCode: "USD" }, measurement: { weight: { value, unit } } },
  });
  function mockVariants(current, saved) {
    mocks.admin.graphql.mockImplementation(async query => {
      let result;
      if (query.includes("VariantTitleOptions")) result = { data: { product: { variants: { nodes: current, pageInfo: { hasNextPage: false } } } } };
      else if (query.includes("VerifyVariantTitles") || query.includes("VerifyVariantInventory")) result = { data: { nodes: saved } };
      else if (query.includes("VariantInventoryBefore")) result = { data: { nodes: current } };
      else if (query.includes("mutation productVariantsBulkUpdate")) result = { data: { productVariantsBulkUpdate: { productVariants: saved, userErrors: [] } } };
      else throw new Error(`Unexpected offline query: ${query}`);
      return { json: async () => result };
    });
  }
  function mutations() { return mocks.admin.graphql.mock.calls.filter(([query]) => query.includes("mutation")); }

  it("allows exact option-based title Undo after checking a completed header", async () => {
    const original = variant(), changed = variant("20 oz");
    mocks.prisma.priceHistory.findMany.mockResolvedValue([entry({
      changeType: "variantTitle", oldPrice: encodeVariantTitle(original.title, original.selectedOptions),
      newPrice: encodeVariantTitle(changed.title, changed.selectedOptions),
    })]);
    mockVariants([changed], [original]);
    const result = await action(undoRequest());
    expect(result).toMatchObject({ success: true, successCount: 1, errorCount: 0 });
    expect(mutations()[0][1].variables.variants).toEqual([{ id: "v1", optionValues: [{ optionName: "Size", name: "15 oz" }] }]);
    expect(mocks.prisma.priceHistory.create).toHaveBeenCalledOnce();
  });

  it("still blocks title Undo if the product changed after the original run", async () => {
    const original = variant(), changed = variant("20 oz");
    mocks.prisma.priceHistory.findMany.mockResolvedValue([entry({
      changeType: "variantTitle", oldPrice: encodeVariantTitle(original.title, original.selectedOptions),
      newPrice: encodeVariantTitle(changed.title, changed.selectedOptions),
    })]);
    mockVariants([variant("30 oz")], [original]);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await action(undoRequest());
    log.mockRestore();
    expect(result).toMatchObject({ success: false, successCount: 0, errorCount: 1 });
    expect(result.errors.join(" ")).toContain("changed since");
    expect(mutations()).toHaveLength(0);
    expect(mocks.prisma.priceHistory.create).not.toHaveBeenCalled();
  });

  it("preserves the exact inventory weight and cost snapshots for partial-header Undo", async () => {
    mocks.prisma.bulkEdit.findFirst.mockResolvedValue(header("partial"));
    const original = variant(), changed = variant("15 oz", "5.75", 12.5, "GRAMS");
    mocks.prisma.priceHistory.findMany.mockResolvedValue([
      entry({ id: "weight-unit", changeType: "weightUnit", oldPrice: encodeInventoryValue("weightUnit", 1.25, "KILOGRAMS"), newPrice: encodeInventoryValue("weightUnit", 12.5, "GRAMS") }),
      entry({ id: "weight", changeType: "weight", oldPrice: encodeInventoryValue("weight", 1.25, "KILOGRAMS"), newPrice: encodeInventoryValue("weight", 12.5, "GRAMS") }),
      entry({ id: "cost", changeType: "cost", oldPrice: encodeInventoryValue("cost", "2.00"), newPrice: encodeInventoryValue("cost", "5.75") }),
    ]);
    mockVariants([changed], [original]);
    const result = await action(undoRequest());
    expect(result).toMatchObject({ success: true, successCount: 3, errorCount: 0 });
    expect(mutations()[0][1].variables.variants).toEqual([{ id: "v1", inventoryItem: {
      measurement: { weight: { value: 1.25, unit: "KILOGRAMS" } }, cost: "2.00",
    } }]);
    expect(mocks.prisma.priceHistory.create).toHaveBeenCalledTimes(3);
  });
});
