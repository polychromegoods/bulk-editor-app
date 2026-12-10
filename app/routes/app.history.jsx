import { useState, useEffect, useCallback } from "react";
import { useLoaderData, useFetcher, useNavigate, useRevalidator } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { displayHistoryValue, variantUpdateErrors } from "../lib/variant-title";
import { prepareVariantTitleChanges, verifyVariantTitleChanges } from "../lib/variant-title.server";
import { INVENTORY_EDIT_FIELDS } from "../lib/variant-inventory";
import { mergeVariantInventoryInput, prepareVariantInventoryChanges, verifyVariantInventoryChanges } from "../lib/variant-inventory.server";
import { historyRunState, historyRunUndoError, isHistoryDetailConfirmed, isHistoryDetailUnverified, isHistoryRunActionable } from "../lib/history-runs";

const runHeaderSelect = { id: true, name: true, status: true, createdAt: true, updatedAt: true, productCount: true };

export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const url = new URL(request.url);
  const requestedPage = Number(url.searchParams.get("page") || 1);
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const search = url.searchParams.get("search") || "";
  const source = url.searchParams.get("source") || "";
  const pageSize = 50;

  const where = { shop };
  if (search) {
    where.productTitle = { contains: search, mode: "insensitive" };
  }
  if (source) {
    where.changeSource = source;
  }

  // BulkEdit has no product title or source columns. Match active filters using
  // saved detail across ALL pages, never just the current 50 detail rows.
  // Header-only runs cannot be matched to product/source filters safely.
  const matchingRuns = search || source ? await prisma.priceHistory.findMany({
    where: { ...where, bulkEditId: { not: null } },
    select: { bulkEditId: true },
    distinct: ["bulkEditId"],
  }) : null;
  const runWhere = { shop, ...(matchingRuns ? { id: { in: matchingRuns.map(row => row.bulkEditId) } } : {}) };

  // Get history grouped by bulkEditId
  const [history, totalCount, bulkEdits] = await Promise.all([
    prisma.priceHistory.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.priceHistory.count({ where }),
    prisma.bulkEdit.findMany({
      where: runWhere,
      orderBy: { createdAt: "desc" },
      take: 50,
      select: runHeaderSelect,
    }),
  ]);

  // A detail page can include runs older than the recent-run list. Fetch their
  // headers too so a missing recent header never grants an unsafe action.
  const recentIds = new Set(bulkEdits.map(run => run.id));
  const olderIds = [...new Set(history.map(row => row.bulkEditId).filter(id => id && !recentIds.has(id)))];
  const olderHeaders = olderIds.length ? await prisma.bulkEdit.findMany({
    where: { shop, id: { in: olderIds } },
    select: runHeaderSelect,
  }) : [];
  const historyRunHeaders = [...bulkEdits, ...olderHeaders];
  const totalPages = Math.ceil(totalCount / pageSize);

  // Compute summary stats (failed or ambiguous targets are not confirmed prices).
  let stats = null;
  try {
    const totalChanges = await prisma.priceHistory.count({ where: { shop } });
    const failedCount = await prisma.priceHistory.count({ where: { shop, changeSource: "bulk_edit_failed" } });
    const statsResult = await prisma.$queryRawUnsafe(
      `SELECT 
        COALESCE(SUM(CASE WHEN CAST("newPrice" AS DOUBLE PRECISION) < CAST("oldPrice" AS DOUBLE PRECISION) THEN 1 ELSE 0 END), 0) as decrease_count,
        COALESCE(SUM(CASE WHEN CAST("newPrice" AS DOUBLE PRECISION) > CAST("oldPrice" AS DOUBLE PRECISION) THEN 1 ELSE 0 END), 0) as increase_count,
        COALESCE(SUM(CASE WHEN CAST("newPrice" AS DOUBLE PRECISION) < CAST("oldPrice" AS DOUBLE PRECISION) THEN CAST("oldPrice" AS DOUBLE PRECISION) - CAST("newPrice" AS DOUBLE PRECISION) ELSE 0 END), 0) as total_saved,
        COALESCE(SUM(CASE WHEN CAST("newPrice" AS DOUBLE PRECISION) > CAST("oldPrice" AS DOUBLE PRECISION) THEN CAST("newPrice" AS DOUBLE PRECISION) - CAST("oldPrice" AS DOUBLE PRECISION) ELSE 0 END), 0) as total_increased
      FROM "PriceHistory" WHERE shop = $1
        AND "changeSource" NOT IN ('bulk_edit_failed', 'bulk_edit_unknown', 'bulk_edit_unverified')
        AND "changeType" IN ('price', 'compareAtPrice', 'automation', 'automation_compare')
        AND "oldPrice" ~ '^[0-9]+(\\.[0-9]+)?$'
        AND "newPrice" ~ '^[0-9]+(\\.[0-9]+)?$'`,
      shop
    );
    if (statsResult && statsResult.length > 0) {
      const row = statsResult[0];
      stats = {
        totalChanges,
        decreaseCount: Number(row.decrease_count),
        increaseCount: Number(row.increase_count),
        totalSaved: Number(row.total_saved).toFixed(2),
        totalIncreased: Number(row.total_increased).toFixed(2),
        failedCount,
      };
    }
  } catch (err) {
    console.error("Stats query failed; saved-detail totals unavailable:", err.message);
    // A failed aggregate cannot truthfully report exact zero totals. Detail
    // pagination still has its own accurate filtered count.
    stats = null;
  }

  return {
    history,
    totalCount,
    page,
    totalPages,
    search,
    source,
    bulkEdits,
    historyRunHeaders,
    stats,
  };
};

export const action = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = session.shop;
  const formData = await request.formData();
  const intent = formData.get("intent");

  if (intent === "clear_history") {
    await prisma.priceHistory.deleteMany({ where: { shop } });
    return { success: true, cleared: true };
  }

  if (intent === "revert_run") {
    const bulkEditId = formData.get("bulkEditId");
    if (!bulkEditId) return { success: false, error: "No bulk edit ID provided" };

    // Enforce the same status restriction as the UI before reading detail or
    // issuing ANY Shopify request. Missing/legacy headers are unconfirmed too.
    const run = await prisma.bulkEdit.findFirst({ where: { id: bulkEditId, shop } });
    const statusError = historyRunUndoError(run);
    if (statusError) return { success: false, error: statusError };

    // Never undo failed entries or ambiguous targets that were not confirmed applied.
    const savedRecords = await prisma.priceHistory.findMany({
      where: { shop, bulkEditId, changeSource: { notIn: ["manual_revert", "bulk_edit_failed", "bulk_edit_unknown", "bulk_edit_unverified"] } },
      orderBy: { createdAt: "desc" },
    });
    const records = savedRecords.filter(rec => rec.changeSource !== "manual_revert" && isHistoryDetailConfirmed(rec));

    if (records.length === 0) return { success: false, error: "No changes found for this run" };

    let successCount = 0;
    let errorCount = 0;
    const errors = [];

    // Group by product for efficient mutation
    const byProduct = {};
    for (const rec of records) {
      if (!byProduct[rec.productId]) byProduct[rec.productId] = [];
      byProduct[rec.productId].push(rec);
    }

    for (const [productId, recs] of Object.entries(byProduct)) {
      try {
        // Separate product-level and variant-level changes
        const productLevelFields = ["title", "vendor", "productType", "status", "tags", "templateSuffix", "handle"];
        const variantLevelFields = ["price", "compareAtPrice", "sku", "barcode", "weight", "weightUnit", "taxable", "cost", "tracked", "variantTitle"];
        const productLevelRecs = recs.filter(r => productLevelFields.includes(r.changeType));
        const inventoryQuantityRecs = recs.filter(r => r.changeType === "inventoryQuantity");
        const variantLevelRecs = recs.filter(r => (variantLevelFields.includes(r.changeType) || !productLevelFields.includes(r.changeType)) && r.changeType !== "inventoryQuantity");

        // Validate exact current/target options before writing anything to this product.
        const titlePlans = await prepareVariantTitleChanges(admin, productId,
          recs.filter(rec => rec.changeType === "variantTitle").map(rec => ({
            variantId: rec.variantId,
            oldValue: rec.newPrice,
            newValue: rec.oldPrice,
          })));
        // Validate inventory snapshots before any product or variant writes as well.
        const inventoryPlans = await prepareVariantInventoryChanges(admin, productId,
          recs.filter(rec => INVENTORY_EDIT_FIELDS.includes(rec.changeType)).map(rec => ({
            variantId: rec.variantId,
            field: rec.changeType,
            oldValue: rec.newPrice,
            newValue: rec.oldPrice,
          })));

        // Revert product-level changes (title, vendor, tags, etc.)
        if (productLevelRecs.length > 0) {
          const productInput = {};
          for (const rec of productLevelRecs) {
            if (rec.changeType === "title") productInput.title = rec.oldPrice;
            else if (rec.changeType === "vendor") productInput.vendor = rec.oldPrice;
            else if (rec.changeType === "productType") productInput.productType = rec.oldPrice;
            else if (rec.changeType === "status") productInput.status = rec.oldPrice;
            else if (rec.changeType === "tags") productInput.tags = (rec.oldPrice || "").split(",").map(t => t.trim()).filter(Boolean);
            else if (rec.changeType === "templateSuffix") productInput.templateSuffix = rec.oldPrice;
            else if (rec.changeType === "handle") productInput.handle = rec.oldPrice;
          }

          const productMutation = `#graphql
            mutation productUpdate($input: ProductInput!) {
              productUpdate(input: $input) {
                product { id }
                userErrors { field message }
              }
            }`;

          const result = await admin.graphql(productMutation, {
            variables: { input: { id: productId, ...productInput } },
          });
          const resultData = await result.json();
          const userErrors = resultData.data?.productUpdate?.userErrors || [];

          if (userErrors.length > 0) {
            errorCount += productLevelRecs.length;
            errors.push(...userErrors.map(error => `${productId}: ${error.message}`));
            console.error(`[History] Revert product-level error for ${productId}:`, userErrors);
          } else {
            successCount += productLevelRecs.length;
            for (const rec of productLevelRecs) {
              await prisma.priceHistory.create({
                data: {
                  shop,
                  productId: rec.productId,
                  variantId: rec.variantId || productId,
                  productTitle: rec.productTitle,
                  variantTitle: rec.variantTitle,
                  oldPrice: rec.newPrice,
                  newPrice: rec.oldPrice,
                  changeType: "revert",
                  changeSource: "manual_revert",
                  bulkEditName: `Undo: ${rec.bulkEditName || "Bulk Edit"}`,
                },
              });
            }
          }
        }

        // Revert variant-level changes (price, compareAtPrice, sku, etc.)
        const variantRevertRecs = variantLevelRecs.filter(r => r.variantId && r.variantId !== productId);
        if (variantRevertRecs.length > 0) {
          // Group by variant to build the mutation input
          const variantMap = {};
          for (const rec of variantRevertRecs) {
            if (!variantMap[rec.variantId]) variantMap[rec.variantId] = { id: rec.variantId };
            const field = rec.changeType;
            if (field === "price" || field === "automation" || field === "automation_compare") {
              variantMap[rec.variantId].price = rec.oldPrice;
            } else if (field === "variantTitle") {
              Object.assign(variantMap[rec.variantId], titlePlans.get(rec.variantId).input);
            } else if (field === "compareAtPrice") {
              variantMap[rec.variantId].compareAtPrice = rec.oldPrice;
            } else if (field === "sku") {
              variantMap[rec.variantId].sku = rec.oldPrice;
            } else if (field === "barcode") {
              variantMap[rec.variantId].barcode = rec.oldPrice;
            } else if (INVENTORY_EDIT_FIELDS.includes(field)) {
              mergeVariantInventoryInput(variantMap[rec.variantId], inventoryPlans.get(rec.variantId));
            } else if (field === "taxable") {
              variantMap[rec.variantId].taxable = rec.oldPrice === "true";
            } else if (field === "tracked") {
              variantMap[rec.variantId].inventoryItem = variantMap[rec.variantId].inventoryItem || {};
              variantMap[rec.variantId].inventoryItem.tracked = rec.oldPrice === "true";
            }
          }

          const variants = Object.values(variantMap);
          const mutation = `#graphql
            mutation productVariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
              productVariantsBulkUpdate(productId: $productId, variants: $variants) {
                productVariants { id price title selectedOptions { name value } }
                userErrors { field message }
              }
            }`;

          const result = await admin.graphql(mutation, {
            variables: { productId, variants },
          });
          const resultData = await result.json();
          const userErrors = variantUpdateErrors(resultData);

          if (userErrors.length > 0) {
            errorCount += variantRevertRecs.length;
            errors.push(...userErrors.map(error => `${productId}: ${error.message}`));
            console.error(`[History] Revert variant-level error for ${productId}:`, userErrors);
          } else {
            if (titlePlans.size > 0) await verifyVariantTitleChanges(admin, titlePlans);
            if (inventoryPlans.size > 0) await verifyVariantInventoryChanges(admin, inventoryPlans);
            successCount += variantRevertRecs.length;
            for (const rec of variantRevertRecs) {
              await prisma.priceHistory.create({
                data: {
                  shop,
                  productId: rec.productId,
                  variantId: rec.variantId,
                  productTitle: rec.productTitle,
                  variantTitle: rec.variantTitle,
                  oldPrice: rec.newPrice,
                  newPrice: rec.oldPrice,
                  changeType: "revert",
                  changeSource: "manual_revert",
                  bulkEditName: `Undo: ${rec.bulkEditName || "Bulk Edit"}`,
                },
              });
            }
          }
        }

        // Revert inventory quantity changes
        if (inventoryQuantityRecs.length > 0) {
          const locResp = await admin.graphql(`#graphql
            query { locations(first: 1) { edges { node { id } } } }`);
          const locData = await locResp.json();
          const locationId = locData.data?.locations?.edges?.[0]?.node?.id;
          if (locationId) {
            for (const rec of inventoryQuantityRecs) {
              try {
                const variantResp = await admin.graphql(`#graphql
                  query ($id: ID!) { productVariant(id: $id) { inventoryItem { id } } }`,
                  { variables: { id: rec.variantId } });
                const variantData = await variantResp.json();
                const inventoryItemId = variantData.data?.productVariant?.inventoryItem?.id;
                if (inventoryItemId) {
                  await admin.graphql(`#graphql
                    mutation inventorySetQuantities($input: InventorySetQuantitiesInput!) {
                      inventorySetQuantities(input: $input) { userErrors { field message } }
                    }`, { variables: { input: { name: "available", reason: "correction", quantities: [{ inventoryItemId, locationId, quantity: parseInt(rec.oldPrice, 10) }], ignoreCompareQuantity: true } } });
                  successCount++;
                  await prisma.priceHistory.create({
                    data: { shop, productId: rec.productId, variantId: rec.variantId, productTitle: rec.productTitle, variantTitle: rec.variantTitle, oldPrice: rec.newPrice, newPrice: rec.oldPrice, changeType: "revert", changeSource: "manual_revert", bulkEditName: `Undo: ${rec.bulkEditName || "Bulk Edit"}` },
                  });
                }
              } catch (e) { errorCount++; }
            }
          }
        }
      } catch (err) {
        errorCount += recs.length;
        errors.push(`${productId}: ${err.message || "Undo failed. Check the product before retrying."}`);
        console.error(`[History] Revert error for product ${productId}:`, err.message);
      }
    }

    return { success: errorCount === 0, reverted: true, successCount, errorCount, errors };
  }

  return { error: "Unknown intent" };
};

export default function HistoryPage() {
  const { history, totalCount, page, totalPages, search, source, bulkEdits = [], historyRunHeaders = bulkEdits, stats } = useLoaderData();
  const fetcher = useFetcher();
  const navigate = useNavigate();
  const revalidator = useRevalidator();
  const shopify = useAppBridge();
  const [searchValue, setSearchValue] = useState(search);
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const [expandedRuns, setExpandedRuns] = useState(new Set());
  const [revertingRun, setRevertingRun] = useState(null);
  const runHeadersById = new Map(historyRunHeaders.map(run => [run.id, run]));

  useEffect(() => { setSearchValue(search); }, [search]);

  // Group history entries by bulkEditId (or by date if no bulkEditId)
  const groupedHistory = (() => {
    const groups = [];
    const byEditId = {};
    const ungrouped = [];

    for (const entry of history) {
      if (entry.bulkEditId) {
        if (!byEditId[entry.bulkEditId]) {
          byEditId[entry.bulkEditId] = {
            id: entry.bulkEditId,
            name: entry.bulkEditName || "Bulk Edit",
            source: entry.changeSource,
            entries: [],
            createdAt: entry.createdAt,
          };
        }
        byEditId[entry.bulkEditId].entries.push(entry);
      } else {
        ungrouped.push(entry);
      }
    }

    // Add grouped runs
    for (const group of Object.values(byEditId)) {
      groups.push(group);
    }

    // Add ungrouped entries as individual "runs"
    for (const entry of ungrouped) {
      groups.push({
        id: entry.id,
        name: entry.bulkEditName || "Single Edit",
        source: entry.changeSource,
        entries: [entry],
        createdAt: entry.createdAt,
      });
    }

    // Sort by most recent first
    groups.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    return groups;
  })();

  const formatPrice = (priceStr, field) => {
    const displayValue = displayHistoryValue(priceStr);
    if (displayValue !== priceStr || ["variantTitle", "weight", "weightUnit"].includes(field)) return displayValue;
    const num = parseFloat(priceStr);
    if (isNaN(num)) return priceStr;
    if (Math.abs(num) >= 1e6) return `$${(num / 1e6).toFixed(1)}M`;
    if (Math.abs(num) >= 1e4) return `$${num.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    return `$${priceStr}`;
  };

  const formatDiff = (diff) => {
    const abs = Math.abs(diff);
    const sign = diff > 0 ? "+" : diff < 0 ? "-" : "";
    if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(1)}M`;
    return `${diff > 0 ? "+" : ""}${diff.toFixed(2)}`;
  };

  const toggleExpand = (runId) => {
    setExpandedRuns(prev => {
      const next = new Set(prev);
      next.has(runId) ? next.delete(runId) : next.add(runId);
      return next;
    });
  };

  useEffect(() => {
    if (fetcher.data?.reverted) {
      if (fetcher.data.errorCount > 0) {
        const detail = fetcher.data.errors?.[0] || "Check the product before retrying.";
        shopify.toast.show(`Reverted ${fetcher.data.successCount} changes; ${fetcher.data.errorCount} failed. ${detail}`, { isError: true });
      } else {
        shopify.toast.show(`Reverted ${fetcher.data.successCount} changes!`);
      }
      setRevertingRun(null);
    }
    if (fetcher.data?.success && fetcher.data?.cleared) {
      shopify.toast.show("History cleared!");
    }
    if (fetcher.data?.error) {
      shopify.toast.show("Error: " + fetcher.data.error);
      setRevertingRun(null);
    }
  }, [fetcher.data, shopify]);

  const handleSearch = () => {
    const params = new URLSearchParams();
    if (searchValue) params.set("search", searchValue);
    if (source) params.set("source", source);
    navigate(`/app/history?${params.toString()}`);
  };

  const handleSourceFilter = (newSource) => {
    const params = new URLSearchParams();
    if (searchValue) params.set("search", searchValue);
    if (newSource) params.set("source", newSource);
    navigate(`/app/history?${params.toString()}`);
  };

  const handleRevertRun = (bulkEditId) => {
    if (!isHistoryRunActionable(runHeadersById.get(bulkEditId))) return;
    setRevertingRun(bulkEditId);
    fetcher.submit({ intent: "revert_run", bulkEditId }, { method: "POST" });
  };

  const handleCloneRun = (bulkEditId) => {
    if (!isHistoryRunActionable(runHeadersById.get(bulkEditId))) return;
    // Navigate to bulk edit with clone parameter
    navigate(`/app/bulk-edit?clone=${encodeURIComponent(bulkEditId)}`);
  };

  const handleNextPage = useCallback(() => {
    if (page >= totalPages) return;
    const params = new URLSearchParams();
    params.set("page", String(page + 1));
    if (search) params.set("search", search);
    if (source) params.set("source", source);
    navigate(`/app/history?${params.toString()}`);
  }, [page, totalPages, search, source, navigate]);

  const handlePrevPage = useCallback(() => {
    if (page <= 1) return;
    const params = new URLSearchParams();
    params.set("page", String(page - 1));
    if (search) params.set("search", search);
    if (source) params.set("source", source);
    navigate(`/app/history?${params.toString()}`);
  }, [page, search, source, navigate]);

  const badgeStyle = (tone) => ({
    display: "inline-block",
    padding: "2px 8px",
    borderRadius: "10px",
    fontSize: "11px",
    fontWeight: "600",
    backgroundColor: tone === "success" ? "#e3f1df" : tone === "critical" ? "#fef3f2" : tone === "warning" ? "#fef8e8" : "#e4e5e7",
    color: tone === "success" ? "#1a7f37" : tone === "critical" ? "#d72c0d" : tone === "warning" ? "#916a00" : "#637381",
  });

  const isReverting = fetcher.state !== "idle";

  return (
    <s-page heading="Edit History">
      {totalCount > 0 && (
        <s-button
          slot="secondary-action"
          tone="critical"
          onClick={() => setShowClearConfirm(true)}
        >
          Clear History
        </s-button>
      )}

      {/* Stats summary */}
      {stats?.totalChanges > 0 && (
        <s-section heading="Saved detail totals (all history)">
          <p style={{ fontSize: "12px", color: "#637381" }}>These totals count saved detail rows, not complete run outcomes. Price totals exclude failed, unknown-outcome, and unverified rows.</p>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(100px, 1fr))", gap: "8px" }}>
            <div style={{ padding: "12px", border: "1px solid #e1e3e5", borderRadius: "10px", textAlign: "center", borderTop: "3px solid #2c6ecb" }}>
              <div style={{ fontSize: "20px", fontWeight: 700, color: "#202223" }}>{stats.totalChanges.toLocaleString()}</div>
              <div style={{ fontSize: "11px", color: "#637381" }}>Saved detail rows</div>
            </div>
            <div style={{ padding: "12px", border: "1px solid #e1e3e5", borderRadius: "10px", textAlign: "center", borderTop: "3px solid #1a7f37" }}>
              <div style={{ fontSize: "20px", fontWeight: 700, color: "#1a7f37" }}>{stats.decreaseCount.toLocaleString()}</div>
              <div style={{ fontSize: "11px", color: "#637381" }}>Decreases</div>
            </div>
            <div style={{ padding: "12px", border: "1px solid #e1e3e5", borderRadius: "10px", textAlign: "center", borderTop: "3px solid #d72c0d" }}>
              <div style={{ fontSize: "20px", fontWeight: 700, color: "#d72c0d" }}>{stats.increaseCount.toLocaleString()}</div>
              <div style={{ fontSize: "11px", color: "#637381" }}>Increases</div>
            </div>
            {stats.failedCount > 0 && (
              <div style={{ padding: "12px", border: "1px solid #fef3f2", borderRadius: "10px", textAlign: "center", borderTop: "3px solid #b71c1c", backgroundColor: "#fef3f2" }}>
                <div style={{ fontSize: "20px", fontWeight: 700, color: "#b71c1c" }}>{stats.failedCount.toLocaleString()}</div>
                <div style={{ fontSize: "11px", color: "#b71c1c" }}>Failed</div>
              </div>
            )}
          </div>
        </s-section>
      )}

      {/* Search and filters */}
      <s-section>
        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
          <div style={{ flex: 1, minWidth: "150px" }}>
            <input
              type="text"
              placeholder="Search by product name..."
              value={searchValue}
              onChange={(e) => setSearchValue(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && handleSearch()}
              style={{ width: "100%", padding: "8px 12px", border: "1px solid #c4cdd5", borderRadius: "8px", fontSize: "14px", boxSizing: "border-box" }}
            />
          </div>
          <button onClick={handleSearch} style={{ padding: "8px 12px", borderRadius: "8px", border: "1px solid #c4cdd5", backgroundColor: "white", cursor: "pointer", fontSize: "14px" }}>Search</button>
          <select
            value={source}
            onChange={(e) => handleSourceFilter(e.target.value)}
            style={{ padding: "8px 12px", border: "1px solid #c4cdd5", borderRadius: "8px", fontSize: "14px", backgroundColor: "white", cursor: "pointer" }}
          >
            <option value="">All Sources</option>
            <option value="bulk_edit">Bulk Edit</option>
            <option value="bulk_edit_failed">Failed</option>
            <option value="bulk_edit_unknown">Outcome Unknown (Needs Verification)</option>
            <option value="bulk_edit_unverified">Needs Verification</option>
            <option value="manual_revert">Manual Revert</option>
            <option value="automation">Automation</option>
          </select>
          {(search || source) && (
            <button
              onClick={() => { setSearchValue(""); navigate("/app/history"); }}
              style={{ padding: "4px 10px", borderRadius: "16px", border: "1px solid #d72c0d", backgroundColor: "#fef3f2", color: "#d72c0d", fontSize: "12px", cursor: "pointer" }}
            >
              Clear ✕
            </button>
          )}
        </div>
      </s-section>

      <s-section heading="Recent bulk edits">
        <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
          <p style={{ flex: 1, fontSize: "12px", color: "#637381" }}>
            Up to 50 recent run headers. Run status is separate from saved detail; no rows does not mean no products changed.
          </p>
          <button type="button" onClick={() => revalidator.revalidate()} disabled={revalidator.state !== "idle"}
            style={{ padding: "6px 10px", border: "1px solid #c4cdd5", borderRadius: "6px", backgroundColor: "white", cursor: "pointer" }}>
            {revalidator.state === "idle" ? "Refresh history" : "Refreshing…"}
          </button>
        </div>
        {(search || source) && <p style={{ fontSize: "12px", color: "#637381" }}>
          Active product/source filters apply to saved detail. Only runs with matching saved detail are shown; header-only runs cannot be matched and are hidden. Clear filters to see them.
        </p>}
        {bulkEdits.length === 0 ? <p style={{ fontSize: "14px", color: "#637381" }}>
          {search || source ? "No recent bulk edit runs match these filters." : "No bulk edit run headers recorded yet. Older saved detail can still appear below."}
        </p> : <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
          {bulkEdits.map(run => {
            const state = historyRunState(run);
            return <article key={run.id} style={{ padding: "12px 16px", border: "1px solid #e1e3e5", borderRadius: "10px", backgroundColor: "white" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <strong style={{ fontSize: "14px" }}>{run.name || "Bulk Edit"}</strong>
                <span style={badgeStyle(state.tone)}>{state.label}</span>
              </div>
              <div style={{ fontSize: "12px", color: "#637381", marginTop: "4px" }}>Run ID: <code>{run.id}</code></div>
              <div style={{ fontSize: "12px", color: "#637381", marginTop: "4px" }}>Started {new Date(run.createdAt).toLocaleString()}</div>
              <p style={{ fontSize: "13px", color: "#637381", marginBottom: 0 }}>{state.guidance}</p>
            </article>;
          })}
        </div>}
      </s-section>

      {/* Grouped edit runs */}
      {groupedHistory.length === 0 ? (
        <s-section heading="Saved change detail">
          <s-box padding="loose" borderWidth="base" borderRadius="base">
            <s-stack direction="block" gap="base" align="center">
              <div style={{ fontSize: "32px" }}>📋</div>
              <s-text tone="subdued">
                {search || source
                  ? "No saved change detail matches your filters."
                  : "No saved change detail is available. Check recent bulk edit status above; an empty history does not confirm that no changes were applied."}
              </s-text>
              <s-button onClick={() => navigate("/app/bulk-edit")}>
                Go to Bulk Edit
              </s-button>
            </s-stack>
          </s-box>
        </s-section>
      ) : (
        <s-section heading="Saved change detail">
          <p style={{ fontSize: "12px", color: "#637381" }}>Counts and net values below cover matching saved rows on this page only, not an entire run. Older runs may have incomplete or cleared history.</p>
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            {groupedHistory.map((run) => {
              const isExpanded = expandedRuns.has(run.id);
              const header = runHeadersById.get(run.id);
              const state = historyRunState(header);
              const canAct = isHistoryRunActionable(header);
              const successEntries = run.entries.filter(isHistoryDetailConfirmed);
              const reversibleEntries = successEntries.filter(e => e.changeSource !== "manual_revert");
              const unverifiedCount = run.entries.filter(isHistoryDetailUnverified).length;
              const failedEntries = run.entries.filter(e => e.changeSource === "bulk_edit_failed");
              const changeCount = successEntries.length;
              const failedCount = failedEntries.length;
              const isRevert = run.source === "manual_revert";
              const isFailed = failedCount === run.entries.length;
              const hasFailures = failedCount > 0 || unverifiedCount > 0;
              const uniqueProducts = [...new Set(run.entries.map(e => e.productId))];
              const priceFields = ["price", "compareAtPrice", "cost", "automation", "automation_compare"];
              // Only compute net change from successful entries
              const netChange = successEntries.reduce((sum, e) => {
                if (!priceFields.includes(e.changeType)) return sum;
                if (displayHistoryValue(e.oldPrice) !== e.oldPrice || displayHistoryValue(e.newPrice) !== e.newPrice) return sum;
                const oldVal = parseFloat(e.oldPrice);
                const newVal = parseFloat(e.newPrice);
                if (isNaN(oldVal) || isNaN(newVal)) return sum;
                return sum + (newVal - oldVal);
              }, 0);

              // Determine border color based on run status
              const borderColor = isFailed ? "#d72c0d" : hasFailures ? "#ffc453" : "#e1e3e5";

              return (
                <div key={run.id} style={{ border: `1px solid ${borderColor}`, borderRadius: "12px", overflow: "hidden", backgroundColor: "white", borderLeft: isFailed ? "4px solid #d72c0d" : hasFailures ? "4px solid #ffc453" : undefined }}>
                  {/* Run header - always visible */}
                  <div
                    style={{ padding: "12px 16px", backgroundColor: isExpanded ? "#f9fafb" : "white", transition: "background-color 0.15s" }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                      <button type="button" onClick={() => toggleExpand(run.id)} aria-expanded={isExpanded}
                        aria-label={`${isExpanded ? "Hide" : "Show"} saved detail for ${run.name}`}
                        style={{ fontSize: "14px", transform: isExpanded ? "rotate(90deg)" : "rotate(0deg)", transition: "transform 0.15s", flexShrink: 0, border: "none", background: "transparent", cursor: "pointer", padding: "6px" }}>▶</button>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                          <span style={{ fontWeight: 700, fontSize: "14px", color: "#202223" }}>{run.name}</span>
                          {changeCount > 0 && (
                            <span style={badgeStyle(isRevert ? "warning" : "success")}>
                              {changeCount} confirmed row{changeCount !== 1 ? "s" : ""}
                            </span>
                          )}
                          {failedCount > 0 && (
                            <span style={badgeStyle("critical")}>
                              {failedCount} failed row{failedCount !== 1 ? "s" : ""}
                            </span>
                          )}
                          {unverifiedCount > 0 && (
                            <span style={badgeStyle("warning")}>{unverifiedCount} needs verification</span>
                          )}
                          <span style={badgeStyle(run.entries[0].bulkEditId ? state.tone : "default")}>
                            {run.entries[0].bulkEditId ? state.label : (run.source || "unknown source").replace(/_/g, " ")}
                          </span>
                        </div>
                        <div style={{ fontSize: "12px", color: "#637381", marginTop: "2px" }}>
                          {uniqueProducts.length} product{uniqueProducts.length !== 1 ? "s" : ""} in saved rows on this page • {new Date(run.createdAt).toLocaleString()}
                          {run.entries[0].bulkEditId && <span style={{ marginLeft: "8px" }}>Run ID: <code>{run.id}</code></span>}
                          {netChange !== 0 && (
                            <span style={{ marginLeft: "8px", color: netChange < 0 ? "#d72c0d" : "#1a7f37", fontWeight: 600 }}>
                              Saved-row net: {formatDiff(netChange)}
                            </span>
                          )}
                        </div>
                        {run.entries[0].bulkEditId && !canAct && (
                          <p style={{ fontSize: "12px", color: "#637381", marginBottom: 0 }}>{state.guidance}</p>
                        )}
                      </div>
                      {/* Action buttons — hide for fully-failed runs (nothing to undo) */}
                      <div style={{ display: "flex", gap: "6px", flexShrink: 0 }}>
                        {canAct && !isRevert && !isFailed && reversibleEntries.length > 0 && run.entries[0].bulkEditId && (
                          <>
                            <button
                              onClick={() => handleCloneRun(run.entries[0].bulkEditId)}
                              style={{ padding: "4px 10px", borderRadius: "6px", border: "1px solid #c4cdd5", backgroundColor: "white", cursor: "pointer", fontSize: "12px", fontWeight: 600, color: "#2c6ecb" }}
                              title="Clone this edit and run it again"
                            >
                              Clone
                            </button>
                            <button
                              onClick={() => handleRevertRun(run.entries[0].bulkEditId)}
                              disabled={isReverting}
                              style={{ padding: "4px 10px", borderRadius: "6px", border: "1px solid #d72c0d", backgroundColor: revertingRun === run.entries[0].bulkEditId ? "#fef3f2" : "white", cursor: isReverting ? "default" : "pointer", fontSize: "12px", fontWeight: 600, color: "#d72c0d", opacity: isReverting ? 0.6 : 1 }}
                              title="Undo all changes in this run"
                            >
                              {revertingRun === run.entries[0].bulkEditId ? "Undoing..." : "Undo Run"}
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Expanded detail */}
                  {isExpanded && (
                    <div style={{ borderTop: "1px solid #e1e3e5" }}>
                      <div style={{ overflowX: "auto" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px" }}>
                          <thead>
                            <tr style={{ backgroundColor: "#f6f6f7" }}>
                              <th style={{ padding: "8px 12px", textAlign: "left", fontWeight: 600, color: "#637381", fontSize: "11px", textTransform: "uppercase" }}>Product</th>
                              <th style={{ padding: "8px 12px", textAlign: "left", fontWeight: 600, color: "#637381", fontSize: "11px", textTransform: "uppercase" }}>Variant</th>
                              <th style={{ padding: "8px 12px", textAlign: "left", fontWeight: 600, color: "#637381", fontSize: "11px", textTransform: "uppercase" }}>Field</th>
                              <th style={{ padding: "8px 12px", textAlign: "right", fontWeight: 600, color: "#637381", fontSize: "11px", textTransform: "uppercase" }}>Old</th>
                              <th style={{ padding: "8px 12px", textAlign: "right", fontWeight: 600, color: "#637381", fontSize: "11px", textTransform: "uppercase" }}>New</th>
                              <th style={{ padding: "8px 12px", textAlign: "right", fontWeight: 600, color: "#637381", fontSize: "11px", textTransform: "uppercase" }}>Status</th>
                            </tr>
                          </thead>
                          <tbody>
                            {run.entries.map((entry) => {
                              const isFail = entry.changeSource === "bulk_edit_failed";
                              const isUnverified = isHistoryDetailUnverified(entry);
                              const oldPrice = parseFloat(entry.oldPrice);
                              const newPrice = parseFloat(entry.newPrice);
                              const diff = newPrice - oldPrice;
                              const isNumeric = !["weight", "weightUnit"].includes(entry.changeType)
                                && displayHistoryValue(entry.oldPrice) === entry.oldPrice
                                && displayHistoryValue(entry.newPrice) === entry.newPrice
                                && !isNaN(oldPrice) && !isNaN(newPrice);
                              return (
                                <tr key={entry.id} style={{ borderBottom: "1px solid #f1f2f3", backgroundColor: isFail ? "#fef3f2" : isUnverified ? "#fef8e8" : "white" }}>
                                  <td style={{ padding: "8px 12px", fontWeight: 600, maxWidth: "150px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={entry.productTitle}>
                                    {entry.productTitle}
                                  </td>
                                  <td style={{ padding: "8px 12px", color: "#637381" }}>
                                    {entry.variantTitle || "Default"}
                                  </td>
                                  <td style={{ padding: "8px 12px", color: "#637381", fontSize: "12px" }}>
                                    {({ variantTitle: "Variant Title", cost: "Cost per item", weightUnit: "Weight Unit" })[entry.changeType] || entry.changeType}
                                  </td>
                                  <td style={{ padding: "8px 12px", textAlign: "right" }}>
                                    {formatPrice(entry.oldPrice, entry.changeType)}
                                  </td>
                                  <td style={{ padding: "8px 12px", textAlign: "right", fontWeight: 600, color: isFail ? "#d72c0d" : undefined }}>
                                    {isFail ? (
                                      <span title={displayHistoryValue(entry.newPrice)} style={{ fontSize: "12px", maxWidth: "180px", display: "inline-block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                        {displayHistoryValue(entry.newPrice)}
                                      </span>
                                    ) : (
                                      formatPrice(entry.newPrice, entry.changeType)
                                    )}
                                    {isUnverified && <div style={{ fontSize: "11px", fontWeight: 400, color: "#916a00" }}>Reviewed target — not confirmed</div>}
                                  </td>
                                  <td style={{ padding: "8px 12px", textAlign: "right" }}>
                                    {isFail ? (
                                      <span style={{ ...badgeStyle("critical"), fontSize: "10px" }}>Failed</span>
                                    ) : isUnverified ? (
                                      <span style={{ ...badgeStyle("warning"), fontSize: "10px" }}>{entry.changeSource === "bulk_edit_unknown" ? "Outcome unknown — needs verification" : "Needs verification"}</span>
                                    ) : isNumeric ? (
                                      <span style={{ color: diff < 0 ? "#d72c0d" : diff > 0 ? "#1a7f37" : "#637381", fontWeight: 600 }}>
                                        {formatDiff(diff)}
                                      </span>
                                    ) : (
                                      <span style={{ ...badgeStyle("success"), fontSize: "10px" }}>Applied</span>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </s-section>
      )}

      {/* Pagination */}
      {totalPages > 1 && (
        <s-section>
          <div style={{ display: "flex", justifyContent: "center", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
            <button
              onClick={handlePrevPage}
              disabled={page <= 1}
              style={{ padding: "8px 16px", borderRadius: "8px", border: "1px solid #c4cdd5", backgroundColor: "white", cursor: page <= 1 ? "default" : "pointer", fontSize: "14px", opacity: page <= 1 ? 0.5 : 1 }}
            >
              ← Previous
            </button>
            <span style={{ fontSize: "14px", color: "#637381" }}>
              Page {page} of {totalPages}
            </span>
            <button
              onClick={handleNextPage}
              disabled={page >= totalPages}
              style={{ padding: "8px 16px", borderRadius: "8px", border: "1px solid #c4cdd5", backgroundColor: "white", cursor: page >= totalPages ? "default" : "pointer", fontSize: "14px", opacity: page >= totalPages ? 0.5 : 1 }}
            >
              Next →
            </button>
          </div>
        </s-section>
      )}

      {/* Clear confirmation dialog */}
      {showClearConfirm && (
        <div style={{ position: "fixed", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 9999 }}>
          <div style={{ backgroundColor: "white", borderRadius: "16px", padding: "24px", maxWidth: "400px", width: "90%", boxShadow: "0 20px 60px rgba(0,0,0,0.3)" }}>
            <div style={{ fontSize: "18px", fontWeight: 700, color: "#202223", marginBottom: "8px" }}>Clear All History?</div>
            <div style={{ fontSize: "14px", color: "#637381", marginBottom: "20px" }}>
              This will permanently delete all saved change detail, including rows outside the current filters. Run headers will remain. This action cannot be undone.
            </div>
            <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end" }}>
              <button onClick={() => setShowClearConfirm(false)} style={{ padding: "8px 16px", borderRadius: "8px", border: "1px solid #c4cdd5", backgroundColor: "white", cursor: "pointer", fontSize: "14px" }}>Cancel</button>
              <button
                onClick={() => {
                  setShowClearConfirm(false);
                  fetcher.submit({ intent: "clear_history" }, { method: "POST" });
                }}
                style={{ padding: "8px 16px", borderRadius: "8px", border: "none", backgroundColor: "#d72c0d", color: "white", cursor: "pointer", fontSize: "14px", fontWeight: 600 }}
              >
                Delete All History
              </button>
            </div>
          </div>
        </div>
      )}
    </s-page>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
