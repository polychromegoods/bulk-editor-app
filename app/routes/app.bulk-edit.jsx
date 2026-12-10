import SelectedProductsPanel from "../components/SelectedProductsPanel";
import ExactPriceAudit from "../components/ExactPriceAudit";
import { auditExactPrice } from "../lib/exact-price-audit";
import SizePriceEditor from "../components/SizePriceEditor";
import { buildSizeCatalog, sizeGroups, sizePriceProblem, sizePriceRows, sizeBatchProblem } from "../lib/size-pricing";
import { activeRules, incompleteRules, isVariantRule, filterCatalog, snapshotSelection, validateReviewedScope, hasDuplicateChanges } from "../lib/bulk-edit-selection";
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useLoaderData, useFetcher, useNavigate, useRouteError, isRouteErrorResponse, useRevalidator, useLocation } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { VARIANT_TITLE_FIELD, parseVariantTitle, titleFromOptions, variantUpdateErrors } from "../lib/variant-title";
import { prepareVariantTitleChanges, verifyVariantTitleChanges } from "../lib/variant-title.server";
import { INVENTORY_EDIT_FIELDS, VARIANT_INVENTORY_FIELDS, WEIGHT_UNIT_LABELS } from "../lib/variant-inventory";
import { prepareVariantInventoryChanges, mergeVariantInventoryInput, verifyVariantInventoryChanges } from "../lib/variant-inventory.server";
import { buildShopifyCandidateQuery, hasActiveProductFilters, productFilterKey, isCurrentProductResponse, productCompletenessError, mergeProductPages, withoutCloneParameter, initialProductFilterRules } from "../lib/bulk-edit-acquisition";
import { getBulkCatalogPage } from "../lib/bulk-catalog-query.server";
import { preflightVariantPriceChanges, verifyVariantPriceChanges } from "../lib/variant-price.server";

// Bulk editing only needs these plan fields; avoid reading unrelated promotion data.
const bulkPlanFields = { plan: true, monthlyEdits: true, monthlyEditReset: true };

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const url = new URL(request.url);
  const cursor = url.searchParams.get("cursor") || null;
  const loadAll = url.searchParams.get("loadAll") === "true";
  const requestId = url.searchParams.get("requestId") || null;
  const sourceId = loadAll ? url.searchParams.get("sourceId") : crypto.randomUUID();
  // Each fetch returns one complete product page. The browser requests the next
  // cursor explicitly; no request hides a capped or partially loaded catalog.
  const requestedSize = Number(url.searchParams.get("pageSize")) || (loadAll ? 100 : 50);
  let products = [], hasNextPage = false, endCursor = cursor, sourceError = null, pageSize = requestedSize;
  try {
    ({products, hasNextPage, endCursor, pageSize} = await getBulkCatalogPage(admin, {first: requestedSize, after: cursor}));
  } catch (err) {
    console.error("[BulkEdit] Catalog page failed:", err.message);
    sourceError = "The complete product and variant data could not be loaded. Reload before configuring an edit.";
  }
  if (loadAll) return {products, hasNextPage, endCursor, pageSize, sourceId, requestId, sourceError};

  const vendors = [...new Set(products.map((p) => p.vendor).filter(Boolean))].sort();
  const productTypes = [...new Set(products.map((p) => p.productType).filter(Boolean))].sort();

  // Fetch ALL tags from the store (not just from loaded products)
  let allTags = [];
  try {
    let tagCursor = null;
    let hasMoreTags = true;
    while (hasMoreTags) {
      const tagResp = await admin.graphql(`#graphql
        query ($first: Int!, $after: String) {
          productTags(first: $first, after: $after) {
            edges { node }
            pageInfo { hasNextPage endCursor }
          }
        }`, { variables: { first: 250, after: tagCursor } });
      const tagData = await tagResp.json();
      const tagEdges = tagData.data?.productTags?.edges || [];
      allTags = allTags.concat(tagEdges.map(e => e.node));
      hasMoreTags = tagData.data?.productTags?.pageInfo?.hasNextPage || false;
      tagCursor = tagData.data?.productTags?.pageInfo?.endCursor || null;
    }
  } catch (tagErr) {
    console.warn("[BulkEdit] Failed to fetch all tags, falling back to product tags:", tagErr.message);
    allTags = [...new Set(products.flatMap((p) => p.tags || []))];
  }
  allTags = [...new Set(allTags)].sort();

  const collectionResponse = await admin.graphql(
    `#graphql
    query {
      collections(first: 100) {
        edges { node { id title } }
      }
    }`
  );
  const collectionData = await collectionResponse.json();
  const collections = (collectionData.data?.collections?.edges || []).map((e) => e.node);

  // Fetch product metafield definitions
  let metafieldDefinitions = [];
  try {
    const mfDefResp = await admin.graphql(`#graphql
      query {
        metafieldDefinitions(first: 100, ownerType: PRODUCT) {
          edges {
            node {
              id name namespace key
              type { name }
              description
            }
          }
        }
      }`);
    const mfDefData = await mfDefResp.json();
    metafieldDefinitions = (mfDefData.data?.metafieldDefinitions?.edges || []).map(e => e.node);
  } catch (mfErr) {
    console.warn("[BulkEdit] Failed to fetch metafield definitions:", mfErr.message);
  }

  // A saved receipt may contain thousands of reviewed changes. Read its plan
  // only for an explicitly requested, finalized clone, never for a normal visit.
  const cloneId = url.searchParams.get("clone");
  const cloneEdit = cloneId
    ? await prisma.bulkEdit.findFirst({ where: { id: cloneId, shop: session.shop, status: { in: ["completed", "partial"] } }, select: { id: true, name: true, changes: true } })
    : null;

  // Get total product count
  const countResponse = await admin.graphql(`#graphql
    query { productsCount { count } }
  `);
  const countData = await countResponse.json();
  const totalProductCount = countData.data?.productsCount?.count || products.length;

  let shopPlan = await prisma.shopPlan.findUnique({ where: { shop: session.shop }, select: bulkPlanFields });
  if (!shopPlan) {
    shopPlan = await prisma.shopPlan.create({ data: { shop: session.shop }, select: bulkPlanFields });
  }

  const now = new Date();
  const resetDate = new Date(shopPlan.monthlyEditReset);
  if (now.getMonth() !== resetDate.getMonth() || now.getFullYear() !== resetDate.getFullYear()) {
    shopPlan = await prisma.shopPlan.update({
      where: { shop: session.shop },
      data: { monthlyEdits: 0, monthlyEditReset: now }, select: bulkPlanFields,
    });
  }

  // New tier limits: free = 15 products per edit, paid = unlimited
  const PRODUCTS_PER_EDIT = { free: 15, unlimited: Infinity, pro: Infinity, premium: Infinity };
  const plan = shopPlan.plan || "free";
  const productsPerEdit = PRODUCTS_PER_EDIT[plan] || 15;
  const monthlyEdits = shopPlan.monthlyEdits || 0;

  return {
    products, vendors, productTypes, allTags, collections,
    shop: session.shop, metafieldDefinitions,
    currentPlan: plan, monthlyEdits, productsPerEdit,
    hasNextPage, endCursor, totalProductCount,
    sourceId, requestId, pageSize, cloneEdit,
    sourceError: sourceError || productCompletenessError(products, false),
  };
};

// Prevent automatic loader revalidation after fetcher actions.
// When the network drops AFTER the action succeeds but BEFORE the revalidation GET,
// React Router throws an unrecoverable error that App Bridge catches as "Application Error".
// By skipping revalidation on fetcher submissions, we keep the component alive so our
// own error handling (networkError state, ErrorBoundary) can display a user-friendly message.
export function shouldRevalidate({ formMethod, currentUrl, nextUrl, defaultShouldRevalidate }) {
  // Only skip revalidation for POST/PUT/DELETE (action submissions)
  // Allow normal GET navigations to revalidate as usual
  if (formMethod && formMethod.toUpperCase() !== "GET") {
    return false;
  }
  // Removing the consumed one-shot clone token must not reset the new draft.
  if ((currentUrl?.searchParams.has("clone") || currentUrl?.searchParams.has("fromTitle"))
      && !nextUrl?.searchParams.has("clone") && !nextUrl?.searchParams.has("fromTitle")
      && currentUrl.pathname === nextUrl?.pathname
      && withoutCloneParameter(currentUrl.search) === nextUrl.search) return false;
  return defaultShouldRevalidate ?? true;
}

export const action = async ({ request }) => {
  let admin, session;
  try {
    ({ admin, session } = await authenticate.admin(request));
  } catch (authErr) {
    if (authErr instanceof Response) throw authErr;
    console.error("[BulkEdit] Authentication failed", { phase: "authenticate", errorType: authErr?.name || "Error" });
    return { success: false, status: "not_started", runId: null, successCount: 0, errorCount: 1, undoChanges: [], networkError: true, message: "Nothing was applied. Authentication failed. Please reload the page and try again." };
  }
  let formData;
  try {
    formData = await request.formData();
  } catch {
    return { success: false, status: "not_started", runId: null, successCount: 0, errorCount: 1, undoChanges: [], errors: [{ product: "Invalid request", errors: ["Nothing was applied. The edit request could not be read. Reload and review the edit again."] }] };
  }
  const intent = formData.get("intent");

  if (intent === "execute") {
    let changes, scope;
    try {
      changes = JSON.parse(formData.get("changes") || "null");
      scope = JSON.parse(formData.get("selection") || "null");
    } catch { /* Malformed and legacy requests fail closed below. */ }
    if (!validateReviewedScope(scope, changes)) {
      return { success: false, successCount: 0, errorCount: 1, totalProducts: 0, undoChanges: [], errors: [{ product: "Selection expired", errors: ["Nothing was applied. Reload Bulk Editor, reselect your products and variants, and review the new edit."] }] };
    }
    let shopPlan;
    try {
      shopPlan = await prisma.shopPlan.findUnique({ where: { shop: session.shop }, select: bulkPlanFields });
      if (!shopPlan) shopPlan = await prisma.shopPlan.create({ data: { shop: session.shop }, select: bulkPlanFields });
    } catch (error) {
      console.error("[BulkEdit] Run declined", { phase: "plan_validation", errorType: error?.name || "Error" });
      return { success: false, status: "not_started", runId: null, successCount: 0, errorCount: 0,
        skippedCount: changes.length, undoChanges: [], totalProducts: 0,
        errors: [{ product: "Plan validation", errors: ["Nothing was applied. Your plan could not be checked. Reload and try again."] }] };
    }
    // New tier limits: free = 15 products per edit, paid = unlimited
    const PRODUCTS_PER_EDIT = { free: 15, unlimited: Infinity, pro: Infinity, premium: Infinity };
    const plan = shopPlan.plan || "free";
    const productsPerEdit = PRODUCTS_PER_EDIT[plan] || 15;

    // Check product count limit for free tier
    const capacityError = sizeBatchProblem(changes);
    if (capacityError) return {success:false, successCount:0, errorCount:1, totalProducts:0, undoChanges:[], errors:[{product:"Selection too large",errors:[capacityError]}]};
    const uniqueProducts = new Set(changes.map(c => c.productId));
    if (productsPerEdit !== Infinity && uniqueProducts.size > productsPerEdit) {
      return { success: false, limitReached: true, currentPlan: plan, productsPerEdit, productsAttempted: uniqueProducts.size };
    }

    const editName = formData.get("editName") || "Bulk Edit";

    let successCount = 0;
    let errorCount = 0;
    const errors = [];
    const historyRecords = [];
    let historyWarning = null;
    let persistedStatus = "processing";
    let stopped = false;

    // Group changes by product
    const changesByProduct = {};
    for (const change of changes) {
      if (!changesByProduct[change.productId]) {
        changesByProduct[change.productId] = [];
      }
      changesByProduct[change.productId].push(change);
    }

    // Fail closed: a durable receipt must exist before the first Shopify call.
    // Keep the complete plan, not a preview, for interrupted-run investigation.
    let run;
    try {
      run = await prisma.bulkEdit.create({ data: {
        shop: session.shop, name: editName, status: "processing",
        productCount: uniqueProducts.size, changes: JSON.stringify(changes),
      } });
      if (!run?.id) throw new Error("History receipt ID is missing");
    } catch (error) {
      console.error("[BulkEdit] Run declined", { phase: "receipt_create", runId: null,
        productCount: uniqueProducts.size, changeCount: changes.length, errorType: error?.name || "Error" });
      return { success: false, status: "history_error", persistedStatus: null, runId: null,
        successCount: 0, errorCount: 0, unknownCount: 0, skippedCount: changes.length,
        totalProducts: uniqueProducts.size, undoChanges: [], partialWarning: true,
        historyWarning: "Nothing was applied. The history receipt could not be created. Reload and try again.",
        errors: [{ product: "History", errors: ["Nothing was applied because history is unavailable."] }] };
    }

    console.info("[BulkEdit] Run started", { runId: run.id, phase: "execute", productCount: uniqueProducts.size, changeCount: changes.length });

    // A payload-less / unreadable response is not proof that a mutation failed.
    const mutationErrors = (result, key, expectedChanges) => {
      const payload = result?.data?.[key];
      const rejectedBeforeExecution = result?.errors?.length && !payload && result.errors.every(error =>
        ["ACCESS_DENIED", "GRAPHQL_VALIDATION_FAILED", "THROTTLED"].includes(error.extensions?.code)
        || /^(Access denied|Not authorized|Syntax Error|Variable .+ (?:invalid|not provided)|Field .+ doesn't exist)/i.test(error.message || ""));
      if (rejectedBeforeExecution) return result.errors;
      if (result?.errors?.length || !payload || !Array.isArray(payload.userErrors)) {
        throw new Error("Shopify did not return a complete mutation result. Check the product before retrying.");
      }
      if (!payload.userErrors.length) {
        const hasSavedResult = key === "productUpdate" ? payload.product?.id === expectedChanges[0]?.productId
          : key === "metafieldsSet" ? Array.isArray(payload.metafields) && payload.metafields.length === expectedChanges.length
          : key === "productVariantsBulkUpdate" ? Array.isArray(payload.productVariants)
            && expectedChanges.every(change => payload.productVariants.some(variant => variant?.id === change.variantId))
          : Boolean(payload.inventoryAdjustmentGroup);
        if (!hasSavedResult) throw new Error("Shopify returned no complete saved result. Check the product before retrying.");
      }
      return payload.userErrors;
    };
    const recordFor = (change, source, message, titlePlans = new Map(), inventoryPlans = new Map()) => {
      const titlePlan = change.field === "variantTitle" ? titlePlans.get(change.variantId) : null;
      const inventoryPlan = INVENTORY_EDIT_FIELDS.includes(change.field) ? inventoryPlans.get(change.variantId) : null;
      return {
        shop: session.shop, productId: change.productId, variantId: change.variantId || change.productId,
        productTitle: change.productTitle || change.productId, variantTitle: change.variantTitle || null,
        oldPrice: String(titlePlan ? titlePlan.before : inventoryPlan ? inventoryPlan.before[change.field] : change.oldValue ?? ""),
        newPrice: String(message ?? (titlePlan ? titlePlan.after : inventoryPlan ? inventoryPlan.after[change.field] : change.newValue ?? "")),
        changeType: change.field, changeSource: source,
      };
    };

    for (const [productId, productChanges] of Object.entries(changesByProduct)) {
      const productHistoryStart = historyRecords.length;
      let inFlightChanges = [];
      let titlePlans = new Map(), inventoryPlans = new Map();
      try {
        // Separate product-level, variant-level, and metafield changes
        const metafieldChanges = productChanges.filter(c => c.field.startsWith("metafield::"));
        const productLevelChanges = productChanges.filter(c => ["title", "handle", "vendor", "productType", "status", "tags", "templateSuffix"].includes(c.field));
        const inventoryQuantityChanges = productChanges.filter(c => c.field === "inventoryQuantity");
        const variantLevelChanges = productChanges.filter(c => ["variantTitle", "price", "compareAtPrice", "sku", "barcode", "weight", "weightUnit", "cost", "taxable", "tracked"].includes(c.field));
        await preflightVariantPriceChanges(admin, productId, variantLevelChanges);
        // Validate title edits against fresh options and ALL siblings before any
        // write for this product. Never rename unselected variants or option names.
        titlePlans = await prepareVariantTitleChanges(admin, productId,
          variantLevelChanges.filter(change => change.field === "variantTitle"));
        inventoryPlans = await prepareVariantInventoryChanges(admin, productId,
          variantLevelChanges.filter(change => INVENTORY_EDIT_FIELDS.includes(change.field)));

        // Apply metafield changes via metafieldsSet
        if (metafieldChanges.length > 0) {
          const metafields = metafieldChanges.map(change => {
            const parts = change.field.split("::"); // metafield::namespace::key
            const namespace = parts[1];
            const key = parts[2];
            return {
              ownerId: productId,
              namespace,
              key,
              value: change.newValue,
              type: "single_line_text_field",
            };
          });

          const metafieldMutation = `#graphql
            mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
              metafieldsSet(metafields: $metafields) {
                metafields { id namespace key value }
                userErrors { field message }
              }
            }`;

          inFlightChanges = metafieldChanges;
          const mfResult = await admin.graphql(metafieldMutation, {
            variables: { metafields },
          });
          const mfResultData = await mfResult.json();
          const mfUserErrors = mutationErrors(mfResultData, "metafieldsSet", metafieldChanges);
          if (mfUserErrors.length > 0) {
            errorCount += metafieldChanges.length;
            errors.push({ product: productChanges[0]?.productTitle, errors: mfUserErrors.map(e => e.message) });
            for (const change of metafieldChanges) {
              historyRecords.push({
                shop: session.shop,
                productId: change.productId,
                variantId: change.variantId || productId,
                productTitle: change.productTitle,
                variantTitle: change.variantTitle || null,
                oldPrice: change.oldValue,
                newPrice: mfUserErrors.map(e => e.message).join("; "),
                changeType: change.field,
                changeSource: "bulk_edit_failed",
              });
            }
          } else {
            successCount += metafieldChanges.length;
            for (const change of metafieldChanges) {
              historyRecords.push({
                shop: session.shop,
                productId: change.productId,
                variantId: change.variantId || productId,
                productTitle: change.productTitle,
                variantTitle: change.variantTitle || null,
                oldPrice: change.oldValue,
                newPrice: change.newValue,
                changeType: change.field,
                changeSource: "bulk_edit",
              });
            }
          }
          inFlightChanges = [];
        }

        // Apply product-level changes
        if (productLevelChanges.length > 0) {
          const productInput = {};
          for (const change of productLevelChanges) {
            if (change.field === "title") productInput.title = change.newValue;
            else if (change.field === "handle") productInput.handle = change.newValue;
            else if (change.field === "vendor") productInput.vendor = change.newValue;
            else if (change.field === "productType") productInput.productType = change.newValue;
            else if (change.field === "status") productInput.status = change.newValue;
            else if (change.field === "tags") productInput.tags = change.newValue.split(",").map(t => t.trim()).filter(Boolean);
            else if (change.field === "templateSuffix") productInput.templateSuffix = change.newValue;
          }

          const productMutation = `#graphql
            mutation productUpdate($input: ProductInput!) {
              productUpdate(input: $input) {
                product { id title vendor productType status tags templateSuffix }
                userErrors { field message }
              }
            }`;

          inFlightChanges = productLevelChanges;
          const result = await admin.graphql(productMutation, {
            variables: { input: { id: productId, ...productInput } },
          });
          const resultData = await result.json();
          const userErrors = mutationErrors(resultData, "productUpdate", productLevelChanges);
          if (userErrors.length > 0) {
            errorCount += productLevelChanges.length;
            errors.push({ product: productChanges[0]?.productTitle, errors: userErrors.map(e => e.message) });
            // Record failed changes in history so they appear in the History page
            for (const change of productLevelChanges) {
              historyRecords.push({
                shop: session.shop,
                productId: change.productId,
                variantId: change.variantId || productId,
                productTitle: change.productTitle,
                variantTitle: change.variantTitle || null,
                oldPrice: change.oldValue,
                newPrice: userErrors.map(e => e.message).join("; "),
                changeType: change.field,
                changeSource: "bulk_edit_failed",
              });
            }
          } else {
            successCount += productLevelChanges.length;
            for (const change of productLevelChanges) {
              historyRecords.push({
                shop: session.shop,
                productId: change.productId,
                variantId: change.variantId || productId,
                productTitle: change.productTitle,
                variantTitle: change.variantTitle || null,
                oldPrice: change.oldValue,
                newPrice: change.newValue,
                changeType: change.field,
                changeSource: "bulk_edit",
              });
            }
            inFlightChanges = [];

            // Create URL redirects for handle changes if requested
            const handleChanges = productLevelChanges.filter(c => c.field === "handle" && c.createRedirect !== false && c.oldValue && c.newValue && c.oldValue !== c.newValue);
            for (const hc of handleChanges) {
              try {
                const redirectMutation = `#graphql
                  mutation urlRedirectCreate($urlRedirect: UrlRedirectInput!) {
                    urlRedirectCreate(urlRedirect: $urlRedirect) {
                      urlRedirect { id path target }
                      userErrors { field message }
                    }
                  }`;
                await admin.graphql(redirectMutation, {
                  variables: {
                    urlRedirect: {
                      path: "/products/" + hc.oldValue,
                      target: "/products/" + hc.newValue,
                    },
                  },
                });
              } catch (redirectErr) {
                // Non-fatal: redirect creation failure shouldn't block the edit
                console.warn("[BulkEdit] URL redirect creation failed", { runId: run.id, phase: "redirect", errorType: redirectErr?.name || "Error" });
              }
            }
          }
          inFlightChanges = [];
        }

        // Apply variant-level changes
        if (variantLevelChanges.length > 0) {
          const variantMap = {};
          for (const change of variantLevelChanges) {
            if (!variantMap[change.variantId]) variantMap[change.variantId] = { id: change.variantId };
            const v = variantMap[change.variantId];
            if (change.field === "price") v.price = change.newValue;
            else if (change.field === "compareAtPrice") v.compareAtPrice = change.newValue;
            else if (change.field === "sku") v.sku = change.newValue;
            else if (change.field === "barcode") v.barcode = change.newValue;
            else if (change.field === "variantTitle") Object.assign(v, titlePlans.get(change.variantId).input);
            else if (INVENTORY_EDIT_FIELDS.includes(change.field)) mergeVariantInventoryInput(v, inventoryPlans.get(change.variantId));
            else if (change.field === "tracked") {
              v.inventoryItem = v.inventoryItem || {};
              v.inventoryItem.tracked = change.newValue === "true";
            }

          }

          const variants = Object.values(variantMap);

          const mutation = `#graphql
            mutation productVariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
              productVariantsBulkUpdate(productId: $productId, variants: $variants) {
                product { id }
                productVariants { id title selectedOptions { name value } price compareAtPrice sku barcode }
                userErrors { field message }
              }
            }`;

          inFlightChanges = variantLevelChanges;
          const result = await admin.graphql(mutation, {
            variables: { productId, variants },
          });
          const resultData = await result.json();
          const userErrors = mutationErrors(resultData, "productVariantsBulkUpdate", variantLevelChanges);
          let verificationError = null;
          if (userErrors.length === 0 && (titlePlans.size > 0 || inventoryPlans.size > 0
              || variantLevelChanges.some(change => change.field === "price" && change.modificationType === "by_size"))) {
            try {
              await verifyVariantTitleChanges(admin, titlePlans);
              await verifyVariantInventoryChanges(admin, inventoryPlans);
              await verifyVariantPriceChanges(admin, productId, variantLevelChanges);
            } catch (error) {
              verificationError = error;
              console.warn("[BulkEdit] Run needs verification", { runId: run.id, phase: "shopify_verification", changeCount: variantLevelChanges.length, errorType: error?.name || "Error" });
            }
          }
          if (userErrors.length > 0) {
            errorCount += variantLevelChanges.length;
            errors.push({ product: productChanges[0]?.productTitle, errors: userErrors.map(e => e.message) });
            // Record failed changes in history so they appear in the History page
            for (const change of variantLevelChanges) {
              historyRecords.push({
                shop: session.shop,
                productId: change.productId,
                variantId: change.variantId,
                productTitle: change.productTitle,
                variantTitle: change.variantTitle || null,
                oldPrice: change.oldValue,
                newPrice: userErrors.map(e => e.message).join("; "),
                changeType: change.field,
                changeSource: "bulk_edit_failed",
              });
            }
          } else {
            if (verificationError) {
              errorCount += variantLevelChanges.length;
              errors.push({ product: productChanges[0]?.productTitle, errors: [
                `Shopify accepted the edit but its saved state could not be verified: ${verificationError.message} Undo data has been preserved; check the product before retrying.`,
              ] });
            } else {
              successCount += variantLevelChanges.length;
            }
            for (const change of variantLevelChanges) {
              const titlePlan = change.field === "variantTitle" ? titlePlans.get(change.variantId) : null;
              const inventoryPlan = INVENTORY_EDIT_FIELDS.includes(change.field) ? inventoryPlans.get(change.variantId) : null;
              historyRecords.push({
                shop: session.shop,
                productId: change.productId,
                variantId: change.variantId,
                productTitle: change.productTitle,
                variantTitle: change.variantTitle || null,
                oldPrice: titlePlan ? titlePlan.before : inventoryPlan ? inventoryPlan.before[change.field] : change.oldValue,
                newPrice: titlePlan ? titlePlan.after : inventoryPlan ? inventoryPlan.after[change.field] : change.newValue,
                changeType: change.field,
                changeSource: verificationError ? "bulk_edit_unverified" : "bulk_edit",
              });
            }
          }
          inFlightChanges = [];
        }

        // Apply inventory quantity changes via inventorySetQuantities
        if (inventoryQuantityChanges.length > 0) {
          // First, get the primary location
          const locResp = await admin.graphql(`#graphql
            query { locations(first: 1) { edges { node { id } } } }`);
          const locData = await locResp.json();
          const locationId = locData.data?.locations?.edges?.[0]?.node?.id;

          if (!locationId) {
            errorCount += inventoryQuantityChanges.length;
            errors.push({ product: productChanges[0]?.productTitle, errors: ["Could not find store location for inventory update"] });
            historyRecords.push(...inventoryQuantityChanges.map(change => recordFor(change, "bulk_edit_failed", "No store location; inventory update was not attempted.")));
          } else {
            for (const change of inventoryQuantityChanges) {
              try {
                // Get the inventory item ID from the variant
                const variantResp = await admin.graphql(`#graphql
                  query ($id: ID!) {
                    productVariant(id: $id) { inventoryItem { id } }
                  }`, { variables: { id: change.variantId } });
                const variantData = await variantResp.json();
                const inventoryItemId = variantData.data?.productVariant?.inventoryItem?.id;

                if (!inventoryItemId) {
                  errorCount++;
                  errors.push({ product: change.productTitle, errors: ["Could not find inventory item for variant"] });
                  historyRecords.push(recordFor(change, "bulk_edit_failed", "No inventory item; inventory update was not attempted."));
                  continue;
                }

                const setQtyMutation = `#graphql
                  mutation inventorySetQuantities($input: InventorySetQuantitiesInput!) {
                    inventorySetQuantities(input: $input) {
                      inventoryAdjustmentGroup { createdAt reason }
                      userErrors { field message }
                    }
                  }`;

                inFlightChanges = [change];
                const setResult = await admin.graphql(setQtyMutation, {
                  variables: {
                    input: {
                      name: "available",
                      reason: "correction",
                      quantities: [{
                        inventoryItemId,
                        locationId,
                        quantity: parseInt(change.newValue, 10),
                      }],
                      ignoreCompareQuantity: true,
                    },
                  },
                });
                const setResultData = await setResult.json();
                const setErrors = mutationErrors(setResultData, "inventorySetQuantities", [change]);

                if (setErrors.length > 0) {
                  errorCount++;
                  errors.push({ product: change.productTitle, errors: setErrors.map(e => e.message) });
                  historyRecords.push({
                    shop: session.shop,
                    productId: change.productId,
                    variantId: change.variantId,
                    productTitle: change.productTitle,
                    variantTitle: change.variantTitle || null,
                    oldPrice: change.oldValue,
                    newPrice: setErrors.map(e => e.message).join("; "),
                    changeType: "inventoryQuantity",
                    changeSource: "bulk_edit_failed",
                  });
                } else {
                  successCount++;
                  historyRecords.push({
                    shop: session.shop,
                    productId: change.productId,
                    variantId: change.variantId,
                    productTitle: change.productTitle,
                    variantTitle: change.variantTitle || null,
                    oldPrice: change.oldValue,
                    newPrice: change.newValue,
                    changeType: "inventoryQuantity",
                    changeSource: "bulk_edit",
                  });
                }
                inFlightChanges = [];
              } catch (invErr) {
                errorCount++;
                console.warn("[BulkEdit] Product request failed", { runId: run.id, phase: inFlightChanges.length ? "shopify_inventory_outcome_unknown" : "inventory_preflight", changeCount: 1, errorType: invErr?.name || "Error" });
                errors.push({ product: change.productTitle, errors: [invErr.message || "Inventory update failed"] });
                const unknown = inFlightChanges.includes(change);
                historyRecords.push(recordFor(change, unknown ? "bulk_edit_unknown" : "bulk_edit_failed",
                  unknown ? undefined : invErr.message || "Inventory update was not attempted."));
                inFlightChanges = [];
              }
            }
          }
        }
      } catch (err) {
        console.warn("[BulkEdit] Product request failed", { runId: run.id, phase: inFlightChanges.length ? "shopify_outcome_unknown" : "product_preflight", changeCount: productChanges.length, unknownCount: inFlightChanges.length, errorType: err?.name || "Error" });
        errors.push({ product: productChanges[0]?.productTitle, errors: [inFlightChanges.length
          ? `Shopify's mutation outcome is unknown: ${err.message || "No response received"}. Check the product before retrying; this request may already have applied.`
          : err.message || "Unknown error"] });
        // Do not relabel earlier successful groups when a later request fails.
        // Only a dispatched request with no definitive response is unknown.
        const recorded = new Set(historyRecords.slice(productHistoryStart)
          .map(record => JSON.stringify([record.variantId, record.changeType])));
        for (const change of productChanges) {
          if (recorded.has(JSON.stringify([change.variantId || change.productId, change.field]))) continue;
          const unknown = inFlightChanges.includes(change);
          historyRecords.push(recordFor(change, unknown ? "bulk_edit_unknown" : "bulk_edit_failed",
            unknown ? undefined : err.message || "Not attempted", titlePlans, inventoryPlans));
        }
      }

      const productRecords = historyRecords.slice(productHistoryStart).map(record => ({
        ...record, oldPrice: String(record.oldPrice ?? ""), newPrice: String(record.newPrice ?? ""),
        productTitle: record.productTitle || record.productId,
        bulkEditId: run.id, bulkEditName: editName,
      }));
      try {
        // A receipt heartbeat and this product's actual outcomes/undo rows must
        // commit together before any request for the next product is started.
        await prisma.$transaction(async tx => {
          if (productRecords.length) await tx.priceHistory.createMany({ data: productRecords });
          await tx.bulkEdit.update({ where: { id: run.id }, data: { status: "processing", updatedAt: new Date() } });
        });
      } catch (error) {
        console.error("[BulkEdit] History checkpoint failed", { runId: run.id, phase: "product_checkpoint", recordedCount: historyRecords.length, errorType: error?.name || "Error" });
        historyWarning = "The edit stopped because a product's results could not be saved to history. Some changes may already be applied. Check Shopify before retrying; keep the undo data from these results.";
        errors.push({ product: "History", errors: [historyWarning] });
        stopped = true;
        break;
      }
    }

    // Counts are row outcomes, not attempts. Unknown/unverified remain errors for
    // legacy result consumers, but are also exposed separately from rejections.
    successCount = historyRecords.filter(record => record.changeSource === "bulk_edit").length;
    const unknownCount = historyRecords.filter(record => ["bulk_edit_unknown", "bulk_edit_unverified"].includes(record.changeSource)).length;
    errorCount = historyRecords.length - successCount;
    const skippedCount = changes.length - historyRecords.length;
    let status = stopped ? "history_error" : unknownCount ? "needs_verification"
      : errorCount === 0 ? "completed" : successCount > 0 ? "partial" : "failed";
    try {
      await prisma.$transaction(async tx => {
        await tx.bulkEdit.update({ where: { id: run.id }, data: { status } });
        await tx.shopPlan.update({ where: { shop: session.shop }, data: { monthlyEdits: { increment: 1 } }, select: { id: true } });
      });
      persistedStatus = status;
    } catch (error) {
      console.error("[BulkEdit] History finalization failed", { runId: run.id, phase: "run_finalize", successCount, errorCount, unknownCount, skippedCount, errorType: error?.name || "Error" });
      status = "history_error";
      historyWarning ||= "Shopify results were received, but the run's final history status could not be saved. Check this run and your products before retrying.";
      errors.push({ product: "History", errors: [historyWarning] });
      // Never leave a known DB failure marked completed. If this also fails,
      // report the last acknowledged status (processing), not false completion.
      try {
        await prisma.bulkEdit.update({ where: { id: run.id }, data: { status: "history_error" } });
        persistedStatus = "history_error";
      } catch { /* The original durable processing receipt remains discoverable. */ }
    }

    const undoChanges = historyRecords.filter(record => ["bulk_edit", "bulk_edit_unverified"].includes(record.changeSource)).map(record => ({
      productId: record.productId, productTitle: record.productTitle,
      variantId: record.variantId, variantTitle: record.variantTitle,
      field: record.changeType, oldValue: record.oldPrice, newValue: record.newPrice,
    }));
    console.info("[BulkEdit] Run ended", { runId: run.id, phase: "execute", status, persistedStatus,
      productCount: uniqueProducts.size, changeCount: changes.length, successCount, errorCount, unknownCount, skippedCount });
    return { success: status === "completed", runId: run.id, status, persistedStatus, historyWarning,
      successCount, errorCount, unknownCount, skippedCount, errors, undoChanges,
      totalProducts: uniqueProducts.size, partialWarning: status !== "completed" };
  }

  if (intent === "search_products") {
    const requestId = String(formData.get("requestId") || "");
    const sourceId = String(formData.get("sourceId") || "");
    const filterKey = String(formData.get("filterKey") || "");
    const cursor = String(formData.get("cursor") || "") || null;
    const first = Number(formData.get("pageSize")) || 100;
    let searchProducts = [], hasNextPage = false, endCursor = cursor, searchError = null, pageSize = first;
    try {
      ({products: searchProducts, hasNextPage, endCursor, pageSize} = await getBulkCatalogPage(admin, {first, after: cursor}));
    } catch (err) {
      console.error("[BulkEdit] Search error:", err.message);
      searchError = "The complete product and variant data could not be loaded. Retry before configuring an edit.";
    }
    const error = searchError || productCompletenessError(searchProducts, false);
    return { success: !error, intent: "search_products", products: searchProducts,
      totalFound: searchProducts.length, requestId, sourceId, filterKey,
      hasNextPage, endCursor, pageSize, complete: !error && !hasNextPage, error };
  }

  if (intent === "revert") {
    const changesRaw = formData.get("changes");
    const changes = JSON.parse(changesRaw);
    let successCount = 0;
    let errorCount = 0;
    const errors = [];

    const changesByProduct = {};
    for (const change of changes) {
      if (!changesByProduct[change.productId]) changesByProduct[change.productId] = [];
      changesByProduct[change.productId].push(change);
    }

    for (const [productId, productChanges] of Object.entries(changesByProduct)) {
      try {
        const metafieldChanges = productChanges.filter(c => c.field.startsWith("metafield::"));
        const productLevelChanges = productChanges.filter(c => ["title", "handle", "vendor", "productType", "status", "tags", "templateSuffix"].includes(c.field));
        const inventoryQuantityChanges = productChanges.filter(c => c.field === "inventoryQuantity");
        const variantLevelChanges = productChanges.filter(c => !c.field.startsWith("metafield::") && !["title", "handle", "vendor", "productType", "status", "tags", "templateSuffix", "inventoryQuantity"].includes(c.field));
        const titlePlans = await prepareVariantTitleChanges(admin, productId,
          variantLevelChanges.filter(change => change.field === "variantTitle").map(change => ({
            variantId: change.variantId, oldValue: change.newValue, newValue: change.oldValue,
          })));
        const inventoryPlans = await prepareVariantInventoryChanges(admin, productId,
          variantLevelChanges.filter(change => INVENTORY_EDIT_FIELDS.includes(change.field)).map(change => ({
            variantId: change.variantId, field: change.field, oldValue: change.newValue, newValue: change.oldValue,
          })));

        // Revert metafield changes
        if (metafieldChanges.length > 0) {
          const metafields = metafieldChanges.map(change => {
            const parts = change.field.split("::");
            return {
              ownerId: productId,
              namespace: parts[1],
              key: parts[2],
              value: change.oldValue || "",
              type: "single_line_text_field",
            };
          });
          await admin.graphql(`#graphql
            mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
              metafieldsSet(metafields: $metafields) { metafields { id } userErrors { field message } }
            }`, { variables: { metafields } });
          successCount += metafieldChanges.length;
        }

        if (productLevelChanges.length > 0) {
          const productInput = {};
          for (const change of productLevelChanges) {
            if (change.field === "title") productInput.title = change.oldValue;
            else if (change.field === "handle") productInput.handle = change.oldValue;
            else if (change.field === "vendor") productInput.vendor = change.oldValue;
            else if (change.field === "productType") productInput.productType = change.oldValue;
            else if (change.field === "status") productInput.status = change.oldValue;
            else if (change.field === "tags") productInput.tags = change.oldValue.split(",").map(t => t.trim()).filter(Boolean);
            else if (change.field === "templateSuffix") productInput.templateSuffix = change.oldValue;
          }
          await admin.graphql(`#graphql
            mutation productUpdate($input: ProductInput!) {
              productUpdate(input: $input) { product { id } userErrors { field message } }
            }`, { variables: { input: { id: productId, ...productInput } } });
          successCount += productLevelChanges.length;
        }

        if (variantLevelChanges.length > 0) {
          const variantMap = {};
          for (const c of variantLevelChanges) {
            const v = variantMap[c.variantId] ||= { id: c.variantId };
            if (c.field === "price") v.price = c.oldValue;
            else if (c.field === "compareAtPrice") v.compareAtPrice = c.oldValue;
            else if (c.field === "sku") v.sku = c.oldValue;
            else if (c.field === "barcode") v.barcode = c.oldValue;
            else if (c.field === "variantTitle") Object.assign(v, titlePlans.get(c.variantId).input);
            else if (INVENTORY_EDIT_FIELDS.includes(c.field)) mergeVariantInventoryInput(v, inventoryPlans.get(c.variantId));
            else if (c.field === "tracked") {
              v.inventoryItem = v.inventoryItem || {};
              v.inventoryItem.tracked = c.oldValue === "true";
            }
          }
          const variants = Object.values(variantMap);
          const response = await admin.graphql(`#graphql
            mutation productVariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
              productVariantsBulkUpdate(productId: $productId, variants: $variants) {
                productVariants { id title selectedOptions { name value } }
                userErrors { field message }
              }
            }`, { variables: { productId, variants } });
          const userErrors = variantUpdateErrors(await response.json());
          if (userErrors.length) throw new Error(userErrors.map(error => error.message).join("; "));
          await verifyVariantTitleChanges(admin, titlePlans);
          await verifyVariantInventoryChanges(admin, inventoryPlans);
          successCount += variantLevelChanges.length;
        }

        // Revert inventory quantity changes
        if (inventoryQuantityChanges.length > 0) {
          const locResp = await admin.graphql(`#graphql
            query { locations(first: 1) { edges { node { id } } } }`);
          const locData = await locResp.json();
          const locationId = locData.data?.locations?.edges?.[0]?.node?.id;
          if (locationId) {
            for (const change of inventoryQuantityChanges) {
              try {
                const variantResp = await admin.graphql(`#graphql
                  query ($id: ID!) { productVariant(id: $id) { inventoryItem { id } } }`,
                  { variables: { id: change.variantId } });
                const variantData = await variantResp.json();
                const inventoryItemId = variantData.data?.productVariant?.inventoryItem?.id;
                if (inventoryItemId) {
                  await admin.graphql(`#graphql
                    mutation inventorySetQuantities($input: InventorySetQuantitiesInput!) {
                      inventorySetQuantities(input: $input) { userErrors { field message } }
                    }`, { variables: { input: { name: "available", reason: "correction", quantities: [{ inventoryItemId, locationId, quantity: parseInt(change.oldValue, 10) }], ignoreCompareQuantity: true } } });
                  successCount++;
                }
              } catch (e) { errorCount++; }
            }
          }
        }
      } catch (err) {
        errorCount += productChanges.length;
        errors.push({ product: productChanges[0]?.productTitle, errors: [err.message || "Undo failed"] });
      }
    }

    return { success: errorCount === 0, successCount, errorCount, errors, reverted: true };
  }

  return { success: false };
};

/* ═══════════════════════════════════════════════════════════════
   FIELD DEFINITIONS — determines what can be edited and how
   ═══════════════════════════════════════════════════════════════ */

const BASE_EDITABLE_FIELDS = [
  // Numeric (variant-level)
  { value: "price", label: "Price", icon: "💰", category: "numeric", level: "variant", accessor: (v) => v.price },
  { value: "compareAtPrice", label: "Compare-at Price", icon: "🏷", category: "numeric", level: "variant", accessor: (v) => v.compareAtPrice },

  // Text (variant-level)
  { ...VARIANT_TITLE_FIELD, icon: "Aa" },
  { value: "sku", label: "SKU", icon: "🔢", category: "text", level: "variant", accessor: (v) => v.sku || "" },
  { value: "barcode", label: "Barcode", icon: "📊", category: "text", level: "variant", accessor: (v) => v.barcode || "" },
  ...VARIANT_INVENTORY_FIELDS.map(field => ({ ...field, icon: field.value === "cost" ? "$" : "W" })),
  { value: "inventoryQuantity", label: "Inventory Quantity", icon: "📦", category: "numeric", level: "variant", accessor: (v) => String(v.inventoryQuantity ?? 0) },
  { value: "tracked", label: "Inventory Tracked", icon: "☑️", category: "select", level: "variant", accessor: (v) => v.inventoryItem?.tracked ? "true" : "false", options: ["true", "false"] },
  // Text (product-level)
  { value: "title", label: "Title", icon: "📝", category: "text", level: "product", accessor: null },
  { value: "handle", label: "Handle (URL)", icon: "🔗", category: "text", level: "product", accessor: null },
  { value: "vendor", label: "Vendor", icon: "🏢", category: "text", level: "product", accessor: null },
  { value: "productType", label: "Product Type", icon: "📂", category: "text", level: "product", accessor: null },
  // Tags (product-level)
  { value: "tags", label: "Tags", icon: "🏷️", category: "tags", level: "product", accessor: null },
  // Select (product-level)
  { value: "status", label: "Status", icon: "🔄", category: "select", level: "product", accessor: null, options: ["ACTIVE", "DRAFT", "ARCHIVED"] },
  { value: "templateSuffix", label: "Product Template", icon: "📄", category: "text", level: "product", accessor: null },
];

// Metafield field value format: "metafield::{namespace}::{key}"
// Known Google Shopping & Facebook/Meta custom label fields (always available)
const KNOWN_GOOGLE_SHOPPING_FIELDS = [
  { namespace: "mm-google-shopping", key: "custom_label_0", name: "Google Custom Label 0" },
  { namespace: "mm-google-shopping", key: "custom_label_1", name: "Google Custom Label 1" },
  { namespace: "mm-google-shopping", key: "custom_label_2", name: "Google Custom Label 2" },
  { namespace: "mm-google-shopping", key: "custom_label_3", name: "Google Custom Label 3" },
  { namespace: "mm-google-shopping", key: "custom_label_4", name: "Google Custom Label 4" },
  { namespace: "mm-google-shopping", key: "custom_product_type", name: "Google Custom Product Type" },
  { namespace: "mm-google-shopping", key: "ads_label", name: "Google Ads Label" },
];

const KNOWN_FACEBOOK_FIELDS = [
  { namespace: "facebook", key: "custom_label_0", name: "Meta Custom Label 0" },
  { namespace: "facebook", key: "custom_label_1", name: "Meta Custom Label 1" },
  { namespace: "facebook", key: "custom_label_2", name: "Meta Custom Label 2" },
  { namespace: "facebook", key: "custom_label_3", name: "Meta Custom Label 3" },
  { namespace: "facebook", key: "custom_label_4", name: "Meta Custom Label 4" },
];

const KNOWN_GOOGLE_NAMESPACE = [
  { namespace: "google", key: "custom_label_0", name: "Google Label 0 (alt)" },
  { namespace: "google", key: "custom_label_1", name: "Google Label 1 (alt)" },
  { namespace: "google", key: "custom_label_2", name: "Google Label 2 (alt)" },
  { namespace: "google", key: "custom_label_3", name: "Google Label 3 (alt)" },
  { namespace: "google", key: "custom_label_4", name: "Google Label 4 (alt)" },
];

function buildMetafieldFields(metafieldDefinitions) {
  const textTypes = ["single_line_text_field", "multi_line_text_field", "url", "color"];
  const numericTypes = ["number_integer", "number_decimal"];

  // Build fields from store definitions
  const definedFields = (metafieldDefinitions || [])
    .filter(d => textTypes.includes(d.type?.name) || numericTypes.includes(d.type?.name))
    .map(d => {
      const isNumeric = numericTypes.includes(d.type?.name);
      const isGoogle = d.namespace === "mm-google-shopping" || d.namespace === "google";
      const isFacebook = d.namespace === "facebook";
      let group = "custom";
      if (isGoogle) group = "google";
      else if (isFacebook) group = "facebook";
      return {
        value: `metafield::${d.namespace}::${d.key}`,
        label: d.name || `${d.namespace}.${d.key}`,
        icon: isGoogle ? "🔍" : isFacebook ? "📘" : "🏷",
        category: isNumeric ? "numeric" : "text",
        level: "product",
        accessor: null,
        isMetafield: true,
        namespace: d.namespace,
        key: d.key,
        metafieldType: d.type?.name,
        group,
      };
    });

  // Track which namespace::key combos already exist from definitions
  const existingKeys = new Set(definedFields.map(f => `${f.namespace}::${f.key}`));

  // Add known Google Shopping fields that don't already have definitions
  const knownFields = [...KNOWN_GOOGLE_SHOPPING_FIELDS, ...KNOWN_FACEBOOK_FIELDS, ...KNOWN_GOOGLE_NAMESPACE]
    .filter(kf => !existingKeys.has(`${kf.namespace}::${kf.key}`))
    .map(kf => {
      const isGoogle = kf.namespace === "mm-google-shopping" || kf.namespace === "google";
      return {
        value: `metafield::${kf.namespace}::${kf.key}`,
        label: kf.name,
        icon: isGoogle ? "🔍" : "📘",
        category: "text",
        level: "product",
        accessor: null,
        isMetafield: true,
        namespace: kf.namespace,
        key: kf.key,
        metafieldType: "single_line_text_field",
        group: isGoogle ? "google" : "facebook",
      };
    });

  return [...definedFields, ...knownFields];
}

// Static reference for non-component code (action handler)
const EDITABLE_FIELDS = BASE_EDITABLE_FIELDS;

const NUMERIC_CHANGE_TYPES = [
  { value: "exact", label: "Set to exact value" },
  { value: "increase_percent", label: "Increase by percentage (%)" },
  { value: "decrease_percent", label: "Decrease by percentage (%)" },
  { value: "increase_fixed", label: "Increase by fixed amount" },
  { value: "decrease_fixed", label: "Decrease by fixed amount" },
];

const TEXT_CHANGE_TYPES = [
  { value: "set", label: "Set text to value" },
  { value: "append", label: "Add text to end" },
  { value: "remove_from_end", label: "Remove text from end" },
  { value: "prepend", label: "Add text to beginning" },
  { value: "remove_from_beginning", label: "Remove text from beginning" },
  { value: "find_replace", label: "Search/Replace" },
];

const TAG_CHANGE_TYPES = [
  { value: "add", label: "Add tags" },
  { value: "remove", label: "Remove tags" },
  { value: "set", label: "Replace all tags" },
];

const SELECT_CHANGE_TYPES = [
  { value: "set", label: "Set to" },
];

function getChangeTypes(fieldValue, allFields) {
  const fields = allFields || EDITABLE_FIELDS;
  const field = fields.find(f => f.value === fieldValue);
  if (!field) return TEXT_CHANGE_TYPES; // metafields default to text
  if (fieldValue === "price") return [...NUMERIC_CHANGE_TYPES, {value: "by_size", label: "Set prices by size"}];
  if (field.category === "numeric") return NUMERIC_CHANGE_TYPES;
  if (field.category === "text") return TEXT_CHANGE_TYPES;
  if (field.category === "tags") return TAG_CHANGE_TYPES;
  if (field.category === "select") return SELECT_CHANGE_TYPES;
  return TEXT_CHANGE_TYPES;
}

function getFieldDef(fieldValue, allFields) {
  const fields = allFields || EDITABLE_FIELDS;
  return fields.find(f => f.value === fieldValue);
}

/* ═══════════════════════════════════════════════════════════════
   FILTER DEFINITIONS
   ═══════════════════════════════════════════════════════════════ */

const isSizePricing = mod => mod.field === "price" && mod.type === "by_size";
const EMPTY_PRODUCTS = [];
const EMPTY_VARIANTS = new Set();

const FILTER_FIELDS = [
  { value: "title", label: "Title", type: "text" },
  { value: "handle", label: "Handle (URL)", type: "text" },
  { value: "vendor", label: "Vendor", type: "text" },
  { value: "productType", label: "Product Type", type: "text" },
  { value: "status", label: "Status", type: "select", options: ["ACTIVE", "DRAFT", "ARCHIVED"] },
  { value: "tags", label: "Tags", type: "text" },
  { value: "sku", label: "SKU", type: "text" },
  { value: "variantTitle", label: "Variant Title", type: "text" },
  { value: "price", label: "Price", type: "number" },
  { value: "compareAtPrice", label: "Compare-at Price", type: "number" },
  { value: "inventoryQuantity", label: "Inventory", type: "number" },
  { value: "weight", label: "Weight", type: "number" },
  { value: "tracked", label: "Inventory Tracked", type: "select", options: ["true", "false"] },
  { value: "templateSuffix", label: "Product Template", type: "text" },
  // ── Metafield filters (Google Shopping) ──
  { value: "metafield::mm-google-shopping::custom_label_0", label: "Google Custom Label 0", type: "text", isMetafield: true },
  { value: "metafield::mm-google-shopping::custom_label_1", label: "Google Custom Label 1", type: "text", isMetafield: true },
  { value: "metafield::mm-google-shopping::custom_label_2", label: "Google Custom Label 2", type: "text", isMetafield: true },
  { value: "metafield::mm-google-shopping::custom_label_3", label: "Google Custom Label 3", type: "text", isMetafield: true },
  { value: "metafield::mm-google-shopping::custom_label_4", label: "Google Custom Label 4", type: "text", isMetafield: true },
  { value: "metafield::mm-google-shopping::custom_product_type", label: "Google Custom Product Type", type: "text", isMetafield: true },
  // ── Metafield filters (Meta/Facebook) ──
  { value: "metafield::facebook::custom_label_0", label: "Meta Custom Label 0", type: "text", isMetafield: true },
  { value: "metafield::facebook::custom_label_1", label: "Meta Custom Label 1", type: "text", isMetafield: true },
  { value: "metafield::facebook::custom_label_2", label: "Meta Custom Label 2", type: "text", isMetafield: true },
  { value: "metafield::facebook::custom_label_3", label: "Meta Custom Label 3", type: "text", isMetafield: true },
  { value: "metafield::facebook::custom_label_4", label: "Meta Custom Label 4", type: "text", isMetafield: true },
];

const TEXT_OPERATORS = [
  { value: "contains", label: "contains" },
  { value: "not_contains", label: "does not contain" },
  { value: "equals", label: "equals" },
  { value: "not_equals", label: "does not equal" },
  { value: "starts_with", label: "starts with" },
  { value: "ends_with", label: "ends with" },
  { value: "is_empty", label: "is empty" },
  { value: "is_not_empty", label: "is not empty" },
];

const NUMBER_OPERATORS = [
  { value: "equals", label: "equals" },
  { value: "not_equals", label: "does not equal" },
  { value: "greater_than", label: "is greater than" },
  { value: "less_than", label: "is less than" },
  { value: "greater_or_equal", label: "is greater than or equal to" },
  { value: "less_or_equal", label: "is less than or equal to" },
  { value: "between", label: "is between" },
];

const SELECT_OPERATORS = [
  { value: "equals", label: "is" },
  { value: "not_equals", label: "is not" },
];

function getOperatorsForField(fieldValue) {
  const field = FILTER_FIELDS.find((f) => f.value === fieldValue);
  if (!field) return TEXT_OPERATORS;
  if (field.type === "number") return NUMBER_OPERATORS;
  if (field.type === "select") return SELECT_OPERATORS;
  return TEXT_OPERATORS;
}

/* ═══════════════════════════════════════════════════════════════
   QUICK PRESETS
   ═══════════════════════════════════════════════════════════════ */

const QUICK_PRESETS = [
  { label: "10% Off", icon: "🏷", mods: [{ field: "price", type: "decrease_percent", value: "10", rounding: "99" }] },
  { label: "20% Off", icon: "🔥", mods: [{ field: "price", type: "decrease_percent", value: "20", rounding: "99" }] },
  { label: "25% Off", icon: "💥", mods: [{ field: "price", type: "decrease_percent", value: "25", rounding: "99" }] },
  { label: "50% Off", icon: "⚡", mods: [{ field: "price", type: "decrease_percent", value: "50", rounding: "99" }] },
  { label: "+10%", icon: "📈", mods: [{ field: "price", type: "increase_percent", value: "10", rounding: "99" }] },
  { label: "+$5", icon: "💵", mods: [{ field: "price", type: "increase_fixed", value: "5", rounding: "none" }] },
  { label: "Set Compare-at", icon: "🏪", mods: [{ field: "compareAtPrice", type: "increase_percent", value: "20", rounding: "99" }], description: "Set compare-at price 20% above current price" },
  { label: "Round to .99", icon: "🎯", mods: [{ field: "price", type: "increase_fixed", value: "0", rounding: "99" }], description: "Round all prices to X.99" },
];

/* ═══════════════════════════════════════════════════════════════
   STYLES
   ═══════════════════════════════════════════════════════════════ */

const styles = {
  stepIndicator: (active, completed, enabled) => ({
    display: "flex", alignItems: "center", gap: "4px", padding: "6px 8px", borderRadius: "24px", border: "none",
    cursor: enabled ? "pointer" : "default", fontWeight: active ? "700" : "500",
    backgroundColor: active ? "#2c6ecb" : completed ? "#e3f1df" : "transparent",
    color: active ? "white" : completed ? "#1a7f37" : enabled ? "#202223" : "#babec3",
    fontSize: "12px", transition: "all 0.2s ease", opacity: enabled ? 1 : 0.5,
  }),
  stepNumber: (active, completed) => ({
    display: "inline-flex", alignItems: "center", justifyContent: "center", width: "20px", height: "20px",
    borderRadius: "50%", fontSize: "11px", fontWeight: "700", flexShrink: 0,
    backgroundColor: active ? "rgba(255,255,255,0.2)" : completed ? "#1a7f37" : "#e4e5e7",
    color: active ? "white" : completed ? "white" : "#637381",
  }),
  input: { width: "100%", padding: "10px 12px", borderRadius: "8px", border: "1px solid #c4cdd5", fontSize: "14px", outline: "none", boxSizing: "border-box" },
  select: { width: "100%", padding: "10px 12px", borderRadius: "8px", border: "1px solid #c4cdd5", fontSize: "14px", outline: "none", backgroundColor: "white", boxSizing: "border-box" },
  primaryBtn: (enabled) => ({
    padding: "10px 24px", borderRadius: "8px", border: "none",
    backgroundColor: enabled ? "#2c6ecb" : "#c4cdd5", color: "white",
    fontSize: "14px", fontWeight: "600", cursor: enabled ? "pointer" : "default", transition: "all 0.15s",
  }),
  secondaryBtn: { padding: "10px 24px", borderRadius: "8px", border: "1px solid #c4cdd5", backgroundColor: "white", fontSize: "14px", cursor: "pointer", transition: "all 0.15s" },
  dangerBtn: (enabled) => ({
    padding: "10px 24px", borderRadius: "8px", border: "none",
    backgroundColor: enabled ? "#d72c0d" : "#c4cdd5", color: "white",
    fontSize: "14px", fontWeight: "600", cursor: enabled ? "pointer" : "default",
  }),
  card: { border: "1px solid #e1e3e5", borderRadius: "12px", padding: "16px", marginBottom: "12px", backgroundColor: "white" },
  productRow: (selected) => ({
    display: "flex", alignItems: "center", gap: "8px", padding: "10px 8px", borderBottom: "1px solid #f1f2f3",
    cursor: "pointer", backgroundColor: selected ? "#f0f5ff" : "transparent", transition: "background-color 0.1s",
    maxWidth: "100%", boxSizing: "border-box", overflow: "hidden",
  }),
  presetBtn: (active) => ({
    display: "flex", flexDirection: "column", alignItems: "center", gap: "4px", padding: "12px 16px", borderRadius: "10px",
    border: active ? "2px solid #2c6ecb" : "1px solid #e1e3e5", backgroundColor: active ? "#f0f5ff" : "white",
    cursor: "pointer", minWidth: "80px", transition: "all 0.15s", fontSize: "12px", fontWeight: "600", color: "#202223",
  }),
  summaryCard: (color) => ({
    flex: 1, minWidth: "80px", padding: "14px 10px", border: "1px solid #e1e3e5", borderRadius: "12px",
    textAlign: "center", borderTop: `3px solid ${color || "#e1e3e5"}`, backgroundColor: "white", boxSizing: "border-box",
  }),
  badge: (tone) => ({
    display: "inline-block", padding: "2px 8px", borderRadius: "10px", fontSize: "11px", fontWeight: "600",
    backgroundColor: tone === "success" ? "#e3f1df" : tone === "critical" ? "#fef3f2" : tone === "warning" ? "#fef8e8" : "#e4e5e7",
    color: tone === "success" ? "#1a7f37" : tone === "critical" ? "#d72c0d" : tone === "warning" ? "#916a00" : "#637381",
  }),
  filterRule: { display: "flex", gap: "6px", alignItems: "center", padding: "8px 10px", backgroundColor: "#f9fafb", borderRadius: "8px", marginBottom: "6px", border: "1px solid #e1e3e5", flexWrap: "wrap", boxSizing: "border-box" },
};

/* ═══════════════════════════════════════════════════════════════
   COMPONENT
   ═══════════════════════════════════════════════════════════════ */

export default function BulkEdit() {
  const loaderData = useLoaderData();
  const location = useLocation();
  const wizardKey = location.state?.bulkEditWizardKey || location.key;
  return <BulkEditWizard key={`${loaderData.shop}:${wizardKey}`} />;
}

function BulkEditWizard() {
  const loaderData = useLoaderData();
  const fetcher = useFetcher();
  const loadMoreFetcher = useFetcher();
  const navigate = useNavigate();
  const shopify = useAppBridge();
  const location = useLocation();
  const revalidator = useRevalidator();

  const { vendors, productTypes, allTags, collections, shop, currentPlan, monthlyEdits, productsPerEdit, totalProductCount, metafieldDefinitions } = loaderData;

  // Build complete field list including metafields
  const allFields = useMemo(() => {
    const metafieldFields = buildMetafieldFields(metafieldDefinitions || []);
    return [...BASE_EDITABLE_FIELDS, ...metafieldFields];
  }, [metafieldDefinitions]);

  // Group metafield fields by category for the dropdown
  const metafieldGroups = useMemo(() => {
    const mfFields = allFields.filter(f => f.isMetafield);
    return {
      google: mfFields.filter(f => f.group === "google"),
      facebook: mfFields.filter(f => f.group === "facebook"),
      custom: mfFields.filter(f => f.group === "custom"),
    };
  }, [allFields]);

  // Paginated product state
  const [allProducts, setAllProducts] = useState(loaderData.products);
  const [hasMore, setHasMore] = useState(loaderData.hasNextPage);
  const [nextCursor, setNextCursor] = useState(loaderData.endCursor);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const products = allProducts;

  const [step, setStep] = useState(1);

  // Step 1 state
  const [filterRules, setFilterRules] = useState(() => initialProductFilterRules(location.search));
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [checkedVariants, setCheckedVariants] = useState(new Set()); // positive membership only
  const [expandedProducts, setExpandedProducts] = useState(new Set()); // products showing variant list
  const [isSearching, setIsSearching] = useState(false);
  const [serverFilteredProducts, setServerFilteredProducts] = useState(null);
  const searchFetcher = useFetcher();
  const [tagSuggestions, setTagSuggestions] = useState([]);
  const [showTagSuggestions, setShowTagSuggestions] = useState(null); // rule id

  // Step 2 state
  const [editName, setEditName] = useState("");
  const [modifications, setModifications] = useState([]);
  const [activePreset, setActivePreset] = useState(null);

  // Post-execution state
  const [executionResult, setExecutionResult] = useState(null);
  const [lastChanges, setLastChanges] = useState(null);
  const [showConfirmDialog, setShowConfirmDialog] = useState(false);
  const [networkError, setNetworkError] = useState(null);
  // Progress tracking
  const [executionProgress, setExecutionProgress] = useState(null);
  const [lockedSelection, setLockedSelection] = useState(function initialLockedSelection() { return null; });

  // A complete, unfiltered candidate snapshot is reusable for every rule in
  // this wizard. Shopify token search must not prune substring/variant matches.
  const sourceRef = useRef(loaderData.sourceId || `${shop || "shop"}:initial`);
  const sourceId = sourceRef.current;
  const pageSizeRef = useRef(loaderData.pageSize || 50);
  const pendingSearch = useRef(null);
  const pendingLoad = useRef(null);
  const [productSourceError, setProductSourceError] = useState(loaderData.sourceError || null);
  const activeProductFilters = hasActiveProductFilters(filterRules);
  const isProductSourcePending = isLoadingMore || isSearching || !!productSourceError
    || (activeProductFilters && hasMore)
    || (step === 1 && loaderData.sourceId && loaderData.sourceId !== sourceId);
  const unfinishedFilters = incompleteRules(filterRules);
  const selectionBlocked = isProductSourcePending || unfinishedFilters;

  const buildShopifyQuery = useCallback(buildShopifyCandidateQuery, []);

  // A read revalidation refreshes Step 1 only. Configure/Review keep their
  // frozen plan, including after Apply. Navigations remount via the wrapper.
  useEffect(() => {
    if (step !== 1 || !loaderData.sourceId || loaderData.sourceId === sourceRef.current) return;
    sourceRef.current = loaderData.sourceId;
    pageSizeRef.current = loaderData.pageSize || 50;
    pendingSearch.current = null;
    pendingLoad.current = null;
    setAllProducts(loaderData.products);
    setHasMore(!!loaderData.hasNextPage);
    setNextCursor(loaderData.endCursor || null);
    setIsLoadingMore(false);
    setIsSearching(false);
    setServerFilteredProducts(null);
    setProductSourceError(loaderData.sourceError || null);
    clearCheckedTargets();
  }, [loaderData.sourceId, step]);

  // Load-all is an explicit unfiltered source extension. It carries identity so
  // a retained fetcher result cannot be appended to a fresh wizard snapshot.
  const loadAllProducts = () => {
    if (!hasMore || isLoadingMore || pendingSearch.current) return;
    const requestId = crypto.randomUUID();
    pendingLoad.current = { requestId, sourceId };
    setProductSourceError(null);
    setIsSearching(false);
    setIsLoadingMore(true);
    const params = new URLSearchParams({ loadAll: "true", cursor: nextCursor || "", requestId, sourceId, pageSize: String(pageSizeRef.current) });
    loadMoreFetcher.load(`/app/bulk-edit?${params}`);
  };

  useEffect(() => {
    const result = loadMoreFetcher.data;
    if (loadMoreFetcher.state !== "idle" || !isCurrentProductResponse(result, pendingLoad.current, sourceRef.current)) return;
    pendingLoad.current = null;
    if (result.pageSize) pageSizeRef.current = result.pageSize;
    setAllProducts(prev => mergeProductPages(prev, result.products));
    setHasMore(!!result.hasNextPage);
    setNextCursor(result.endCursor || null);
    setProductSourceError(result.sourceError || null);
    if (!result.sourceError && result.hasNextPage) {
      const requestId = crypto.randomUUID();
      const activeSourceId = sourceRef.current;
      pendingLoad.current = { requestId, sourceId: activeSourceId };
      const params = new URLSearchParams({ loadAll: "true", cursor: result.endCursor || "", requestId, sourceId: activeSourceId });
      if (result.pageSize) params.set("pageSize", String(result.pageSize));
      loadMoreFetcher.load(`/app/bulk-edit?${params}`);
      return;
    }
    setIsLoadingMore(false);
  }, [loadMoreFetcher.data, loadMoreFetcher.state]);

  // Search scans the authorized catalog one page at a time, starting after the
  // already loaded page. Each response belongs to the source, not an obsolete
  // query. Local filters are always applied to the current rule set by catalog.
  useEffect(() => {
    const result = searchFetcher.data;
    if (searchFetcher.state !== "idle" || !isCurrentProductResponse(result, pendingSearch.current, sourceRef.current)) return;
    pendingSearch.current = null;
    if (result.pageSize) pageSizeRef.current = result.pageSize;
    if (!result.success || result.error) {
      setProductSourceError(result.error || "Product search failed. Retry before configuring an edit.");
      setIsSearching(false);
      return;
    }
    setAllProducts(prev => mergeProductPages(prev, result.products));
    setServerFilteredProducts(null);
    setHasMore(!!result.hasNextPage);
    setNextCursor(result.endCursor || null);
    setProductSourceError(null);
    setIsSearching(false);
  }, [searchFetcher.data, searchFetcher.state]);

  useEffect(() => {
    if (!activeProductFilters || !hasMore || isLoadingMore || productSourceError || pendingSearch.current) return;
    setIsSearching(true);
    const timer = setTimeout(() => {
      const requestId = crypto.randomUUID();
      pendingSearch.current = { requestId, sourceId };
      searchFetcher.submit({ intent: "search_products", query: buildShopifyQuery(),
        cursor: nextCursor || "", requestId, sourceId, pageSize: String(pageSizeRef.current), filterKey: productFilterKey(filterRules) }, { method: "POST" });
    }, 500);
    return () => { clearTimeout(timer); };
  }, [activeProductFilters, hasMore, nextCursor, isLoadingMore, productSourceError, sourceId]);

  // Timeouts fail closed. A delayed response cannot clear the error or silently
  // become a valid source after the user has retried or started another edit.
  useEffect(() => {
    if (!isSearching && !isLoadingMore) return;
    const timer = setTimeout(() => {
      pendingSearch.current = null;
      pendingLoad.current = null;
      setIsSearching(false);
      setIsLoadingMore(false);
      setProductSourceError("Loading products timed out. Retry before configuring an edit.");
    }, 30000);
    return () => clearTimeout(timer);
  }, [isSearching, isLoadingMore, nextCursor]);

  // Clearing filters cancels a pending debounce, but a catalog page already in
  // flight may still be safely merged: it is never a filtered search result.
  useEffect(() => {
    if (!activeProductFilters && !pendingSearch.current) setIsSearching(false);
    setServerFilteredProducts(null);
  }, [activeProductFilters]);

  // Update tag suggestions when typing in a tag filter
  const updateTagSuggestions = useCallback((value) => {
    if (!value) { setTagSuggestions([]); return; }
    const lower = value.toLowerCase();
    const matches = allTags.filter(t => t.toLowerCase().includes(lower)).slice(0, 10);
    setTagSuggestions(matches);
  }, [allTags]);

  const consumedClone = useRef(false);
  // Consume the URL handoff, not browser storage or prior wizard state. The
  // replacement entry retains only a key, never product IDs or modifications.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const cloneId = params.get("clone");
    if ((cloneId || params.has("fromTitle")) && !consumedClone.current) {
      consumedClone.current = true;
      navigate({ pathname: location.pathname, search: withoutCloneParameter(location.search) }, {
        replace: true, state: { bulkEditWizardKey: location.state?.bulkEditWizardKey || location.key },
      });
      const editToClone = cloneId && loaderData.cloneEdit;
      if (editToClone && editToClone.changes) {
        try {
          const changes = JSON.parse(editToClone.changes);
          // Extract unique modifications from the changes
          const modMap = new Map();
          for (const c of changes) {
            const key = `${c.field}-${c.modificationType}`;
            if (!modMap.has(key)) {
              modMap.set(key, { id: Date.now() + modMap.size, field: c.field, type: c.modificationType || "exact", value: "", value2: "", rounding: "none" });
            }
          }
          if (modMap.size > 0) {
            setModifications([...modMap.values()]);
            setEditName(`${editToClone.name} (copy)`);
            shopify.toast.show(`Cloned "${editToClone.name}" — select products and configure values`);
          }
        } catch (e) {
          console.warn("Failed to parse clone data:", e);
        }
      }
    }
  }, []);

  // ── Filter rule management ──
  const clearCheckedTargets = () => {
    setSelectedIds(new Set());
    setCheckedVariants(new Set());
    setExpandedProducts(new Set());
    setLockedSelection(null);
  };
  const addFilterRule = () => {
    clearCheckedTargets();
    setFilterRules((prev) => [...prev, { id: crypto.randomUUID(), field: "title", operator: "contains", value: "", value2: "", required: true }]);
  };

  const updateFilterRule = (id, key, val) => {
    clearCheckedTargets();
    setFilterRules((prev) =>
      prev.map((r) => {
        if (r.id !== id) return r;
        const updated = { ...r, [key]: val, required: true };
        if (key === "field") {
          const ops = getOperatorsForField(val);
          updated.operator = ops[0]?.value || "contains";
          updated.value = "";
          updated.value2 = "";
        }
        if (key === "operator" && ["is_empty", "is_not_empty"].includes(val)) {
          updated.value = "";
          updated.value2 = "";
        }
        return updated;
      })
    );
  };

  const removeFilterRule = (id) => { clearCheckedTargets(); setFilterRules(prev => prev.filter(r => r.id !== id)); };
  const clearAllFilters = () => {
    clearCheckedTargets();
    setFilterRules([]);
    setServerFilteredProducts(null);
    setTagSuggestions([]);
    setShowTagSuggestions(null);
  };

  // Freeze positive product/variant membership at Continue. Later searches,
  // pagination or revalidation cannot change the plan on Configure or Review.
  const catalog = useMemo(() => filterCatalog(serverFilteredProducts ?? products, filterRules), [serverFilteredProducts, products, filterRules]);
  const filtered = catalog.rows;
  const draftSelection = useMemo(() => snapshotSelection(catalog, selectedIds, checkedVariants), [catalog, selectedIds, checkedVariants]);
  const effectiveSelection = step === 1 ? draftSelection : lockedSelection;
  const selected = effectiveSelection?.selected ?? EMPTY_PRODUCTS;
  const excludedVariantIds = effectiveSelection?.excluded ?? EMPTY_VARIANTS;
  const totalVariants = effectiveSelection?.count ?? 0;
  const sizeCatalog = useMemo(() => buildSizeCatalog(lockedSelection?.selected ?? EMPTY_PRODUCTS, lockedSelection?.excluded ?? EMPTY_VARIANTS), [lockedSelection]);
  const allChecked = filtered.length > 0 && draftSelection.count === catalog.matchIds.size;
  const configure = () => {
    if (!canConfigure || step !== 1) return;
    // A pricing grid belongs to the just-reviewed selection, not to a future
    // selection with coincidentally identical size labels.
    const defaultOption = modifications.some(isSizePricing) ? buildSizeCatalog(draftSelection.selected, draftSelection.excluded).defaultKey : "";
    setModifications(prev => prev.map(m => isSizePricing(m) ? {...m, sizePrices: {}, sizeOptionKey: defaultOption || ""} : m));
    setLockedSelection({ ...draftSelection, rules: activeRules(filterRules) });
    setStep(2);
  };
  const toggleProduct = product => {
    if (selectionBlocked) return;
    const removing = selectedIds.has(product.id);
    setSelectedIds(prev => { const next = new Set(prev); if (removing) next.delete(product.id); else next.add(product.id); return next; });
    setCheckedVariants(prev => {
      const next = new Set(prev);
      for (const {node} of product.variants.edges) {
        if (removing) next.delete(node.id); else if (catalog.matchIds.has(node.id)) next.add(node.id);
      }
      return next;
    });
    if (!removing && catalog.hasVariantRules) setExpandedProducts(prev => new Set(prev).add(product.id));
  };
  const toggleVariant = (product, id) => {
    if (selectionBlocked || !catalog.matchIds.has(id)) return;
    const next = new Set(checkedVariants);
    if (next.has(id)) next.delete(id); else next.add(id);
    setCheckedVariants(next);
    const stillSelected = product.variants.edges.some(({node}) => next.has(node.id) && catalog.matchIds.has(node.id));
    setSelectedIds(prev => { const ids = new Set(prev); if (stillSelected) ids.add(product.id); else ids.delete(product.id); return ids; });
  };
  const toggleExpandProduct = id => setExpandedProducts(prev => {
    const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next;
  });
  const toggleAll = () => {
    if (selectionBlocked) return;
    setSelectedIds(allChecked ? new Set() : new Set(filtered.map(p => p.id)));
    setCheckedVariants(allChecked ? new Set() : new Set(catalog.matchIds));
  };

  // ── Modification management ──
  const addMod = () =>
    setModifications((prev) => [
      ...prev,
      { id: crypto.randomUUID(), field: "price", type: "exact", value: "", value2: "", rounding: "none", caseInsensitive: true, createRedirect: false, compareAtOption: "none", compareAtValue: "" },
    ]);

  const addSizePricing = () => {
    setActivePreset(null);
    setModifications(prev => [...prev, {id: crypto.randomUUID(), field: "price", type: "by_size", sizeOptionKey: sizeCatalog.defaultKey || "", sizePrices: {}, value: "", rounding: "none", compareAtOption: "none"}]);
  };
  const setSizePrice = (id, key, value) => setModifications(prev => prev.map(m => m.id === id && isSizePricing(m)
    ? {...m, sizePrices: {...m.sizePrices, [key]: value}} : m));
  const updateMod = (id, key, val) =>
    setModifications((prev) =>
      prev.map((m) => {
        if (m.id !== id) return m;
        const updated = { ...m, [key]: val };
        if (key === "sizeOptionKey") updated.sizePrices = {};
        if ((key === "type" && (val === "by_size" || m.type === "by_size")) || (key === "field" && m.type === "by_size")) {
          Object.assign(updated, {sizePrices:{}, sizeOptionKey: val === "by_size" ? sizeCatalog.defaultKey || "" : "", value:"", value2:"", rounding:"none", compareAtOption:"none", compareAtValue:"", _compareAtExpanded:false});
        }
        // When field changes, reset type to first available for that category
        if (key === "field") {
          const types = getChangeTypes(val, allFields);
          updated.type = types[0]?.value || "exact";
          updated.value = "";
          updated.value2 = "";
          updated.rounding = "none";
          updated.caseInsensitive = true;
          updated.createRedirect = val === "handle";
          updated.compareAtOption = "none";
          updated.compareAtValue = "";
        }
        return updated;
      })
    );

  const removeMod = (id) => setModifications((prev) => prev.filter((m) => m.id !== id));

  const applyPreset = (preset, index) => {
    setActivePreset(index);
    setModifications(preset.mods.map((m, i) => ({ ...m, id: Date.now() + i, value2: "" })));
  };

  // ── Value calculation ──
  const calcValue = useCallback((current, mod) => {
    const fieldDef = getFieldDef(mod.field, allFields);
    if (!fieldDef) return null;

    if (fieldDef.category === "numeric") {
      const c = parseFloat(current || "0");
      const v = parseFloat(mod.value);
      if (isNaN(v)) return null;
      let r;
      switch (mod.type) {
        case "exact": r = v; break;
        case "increase_percent": r = c * (1 + v / 100); break;
        case "decrease_percent": r = c * (1 - v / 100); break;
        case "increase_fixed": r = c + v; break;
        case "decrease_fixed": r = c - v; break;
        default: r = c;
      }
      const priceFields = ["price", "compareAtPrice", "cost"];
      if (priceFields.includes(mod.field)) {
        if (mod.rounding === "99") r = Math.floor(r) + 0.99;
        else if (mod.rounding === "95") r = Math.floor(r) + 0.95;
        else if (mod.rounding === "whole") r = Math.round(r);
        return Math.max(0, r).toFixed(2);
      }
      // Non-price numeric: no forced decimals
      r = Math.max(0, r);
      return r % 1 === 0 ? String(r) : String(parseFloat(r.toFixed(4)));
    }

    if (fieldDef.category === "text") {
      const cur = current || "";
      switch (mod.type) {
        case "set": return mod.value;
        case "prepend": {
          if (!cur) return mod.value;
          const sep = (mod.value.endsWith(" ") || cur.startsWith(" ")) ? "" : " ";
          return mod.value + sep + cur;
        }
        case "append": {
          if (!cur) return mod.value;
          const sep = (cur.endsWith(" ") || mod.value.startsWith(" ")) ? "" : " ";
          return cur + sep + mod.value;
        }
        case "find_replace": {
          const caseInsensitive = mod.caseInsensitive !== false;
          if (caseInsensitive) {
            const escaped = mod.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            return cur.replace(new RegExp(escaped, 'gi'), mod.value2 || "");
          }
          return cur.split(mod.value).join(mod.value2 || "");
        }
        case "remove_from_end": {
          const caseIns = mod.caseInsensitive !== false;
          const sv = mod.value;
          if (!sv) return cur;
          if (caseIns ? cur.toLowerCase().endsWith(sv.toLowerCase()) : cur.endsWith(sv)) {
            return cur.slice(0, cur.length - sv.length);
          }
          return cur;
        }
        case "remove_from_beginning": {
          const caseIns = mod.caseInsensitive !== false;
          const sv = mod.value;
          if (!sv) return cur;
          if (caseIns ? cur.toLowerCase().startsWith(sv.toLowerCase()) : cur.startsWith(sv)) {
            return cur.slice(sv.length);
          }
          return cur;
        }
        default: return cur;
      }
    }

    if (fieldDef.category === "tags") {
      const curTags = (current || "").split(",").map(t => t.trim()).filter(Boolean);
      switch (mod.type) {
        case "add": {
          const newTags = mod.value.split(",").map(t => t.trim()).filter(Boolean);
          return [...new Set([...curTags, ...newTags])].join(", ");
        }
        case "remove": {
          const removeTags = mod.value.split(",").map(t => t.trim().toLowerCase());
          return curTags.filter(t => !removeTags.includes(t.toLowerCase())).join(", ");
        }
        case "set": return mod.value;
        default: return current;
      }
    }

    if (fieldDef.category === "select") {
      return mod.value;
    }

    return null;
  }, [allFields]);

  // Helper to get current metafield value from product
  const getMetafieldValue = (product, namespace, key) => {
    const mfEdges = product.metafields?.edges || [];
    const mf = mfEdges.find(e => e.node.namespace === namespace && e.node.key === key);
    return mf?.node?.value || "";
  };

  const weightContext = useCallback((variant, field) => ["weight", "weightUnit"].includes(field) ? {
    oldUnit: variant.inventoryItem?.measurement?.weight?.unit,
    oldWeight: variant.inventoryItem?.measurement?.weight?.value,
    newUnit: modifications.find(mod => mod.field === "weightUnit")?.value || variant.inventoryItem?.measurement?.weight?.unit,
  } : {}, [modifications]);

  const sizeErrors = useMemo(() => modifications.filter(isSizePricing).map(m => sizePriceProblem(sizeCatalog, m)).filter(Boolean), [sizeCatalog, modifications]);
  // ── Build changes ──
  const changes = useMemo(() => {
    if (modifications.length === 0 || sizeErrors.length || !modifications.every(mod => isSizePricing(mod) || mod.value)) return [];
    const result = modifications.filter(isSizePricing).flatMap(m => sizePriceRows(sizeCatalog, m));
    const standardMods = modifications.filter(m => !isSizePricing(m));
    for (const product of selected) {
      for (const mod of standardMods) {
        const fieldDef = getFieldDef(mod.field, allFields);
        if (!fieldDef) continue;

        if (fieldDef.level === "product") {
          // Product-level field — one change per product
          let cur;
          if (fieldDef.isMetafield) {
            cur = getMetafieldValue(product, fieldDef.namespace, fieldDef.key);
          } else if (mod.field === "tags") {
            cur = (product.tags || []).join(", ");
          } else {
            cur = product[mod.field] || "";
          }

          const nv = calcValue(cur, mod);
          if (nv === null) continue;
          if (nv === cur) continue;

          result.push({
            productId: product.id,
            productTitle: product.title,
            variantId: null,
            variantTitle: null,
            field: mod.field,
            oldValue: cur,
            newValue: nv,
            modificationType: mod.type,
            ...(mod.field === "handle" ? { createRedirect: mod.createRedirect !== false } : {}),
          });
        } else {
          // Variant-level field — one change per variant
          for (const edge of product.variants?.edges || []) {
            const variant = edge.node;
            // Skip excluded variants (from variant title filter)
            if (excludedVariantIds.has(variant.id)) continue;
            const cur = fieldDef.accessor ? fieldDef.accessor(variant) : "";
            if (!cur && mod.field !== "cost" && mod.type !== "exact" && mod.type !== "set" && fieldDef.category === "numeric") continue;

            const nv = calcValue(cur || (fieldDef.category === "numeric" ? "0" : ""), mod);
            if (nv === null) continue;

            const preserveBlank = ["cost", "weight", "compareAtPrice"].includes(mod.field);
            const blank = cur == null || cur === "";
            const sameValue = fieldDef.category === "numeric"
              ? !(preserveBlank && blank) && parseFloat(cur || "0") === parseFloat(nv)
              : (cur ?? "") === nv;
            if (!sameValue) result.push({
              productId: product.id, productTitle: product.title,
              variantId: variant.id, variantTitle: variant.title, field: mod.field,
              oldValue: preserveBlank ? (cur ?? "") : cur ?? (fieldDef.category === "numeric" ? "0" : ""),
              newValue: nv, modificationType: mod.type, ...weightContext(variant, mod.field),
            });
            // Also show compare-at price change in preview
            if (mod.field === "price" && mod.compareAtOption && mod.compareAtOption !== "none") {
              const curCompare = variant.compareAtPrice ?? "";
              let newCompare;
              if (mod.compareAtOption === "current") {
                newCompare = cur || "0";
              } else if (mod.compareAtOption === "fixed") {
                newCompare = mod.compareAtValue || "0";
              }
              if (newCompare && parseFloat(curCompare) !== parseFloat(newCompare)) {
                result.push({ productId: product.id, productTitle: product.title, variantId: variant.id, variantTitle: variant.title, field: "compareAtPrice", oldValue: curCompare, newValue: newCompare, modificationType: "exact" });
              }
            }
          }
        }
      }
    }
    return result;
  }, [selected, modifications, allFields, excludedVariantIds, calcValue, weightContext, sizeCatalog, sizeErrors]);

  const changedProductCount = useMemo(() => new Set(changes.map(change => change.productId)).size, [changes]);
  const unchangedProductCount = selected.length - changedProductCount;

  const titleValidationErrors = useMemo(() => {
    const titleMods = modifications.filter(mod => mod.field === "variantTitle");
    if (titleMods.length === 0) return [];
    if (titleMods.length > 1) return ["Use one Variant Title modification at a time. Run additional title changes separately."];
    const mod = titleMods[0];
    if (!mod.value) return [];
    const errors = new Set();
    for (const product of selected) {
      const combinations = new Map();
      for (const { node: variant } of product.variants?.edges || []) {
        const isSelected = !excludedVariantIds.has(variant.id);
        let options = variant.selectedOptions;
        let changed = false;
        if (isSelected) {
          const value = calcValue(variant.title, mod);
          changed = value !== variant.title;
          if (changed) {
            try {
              options = parseVariantTitle(value, variant.selectedOptions);
            } catch (error) {
              errors.add(`${product.title}: ${error.message}`);
              continue;
            }
          }
        }
        if (!options) continue; // Server preflight also checks every unloaded sibling.
        const key = JSON.stringify(options.map(option => option.value));
        const previous = combinations.get(key);
        if (previous && (previous.changed || changed)) {
          errors.add(`${product.title}: "${titleFromOptions(options)}" would duplicate another variant. Each option combination must be unique.`);
        }
        combinations.set(key, { changed });
      }
    }
    return [...errors];
  }, [selected, modifications, excludedVariantIds, calcValue]);

  const inventoryValidationErrors = useMemo(() => {
    const errors = new Set();
    const seen = new Set();
    for (const mod of modifications.filter(mod => INVENTORY_EDIT_FIELDS.includes(mod.field))) {
      if (seen.has(mod.field)) errors.add(`Use one ${getFieldDef(mod.field, allFields)?.label} modification per edit.`);
      seen.add(mod.field);
      if (!mod.value) continue;
      if (mod.field !== "weightUnit" && (!Number.isFinite(Number(mod.value)) || (mod.type === "exact" && Number(mod.value) < 0))) {
        errors.add("Cost and weight must be finite numbers of zero or more.");
      }
      for (const product of selected) {
        for (const { node: variant } of product.variants?.edges || []) {
          if (excludedVariantIds.has(variant.id)) continue;
          if (mod.field === "cost" && (!variant.inventoryItem || !("unitCost" in variant.inventoryItem))) {
            errors.add("Current costs are unavailable. Check View product costs permission and reload before editing cost.");
          }
          if (mod.field !== "cost" && !variant.inventoryItem?.measurement?.weight) {
            const measurement = variant.inventoryItem?.measurement;
            const addingFirstWeight = measurement?.weight === null && ["weight", "weightUnit"].every(field => modifications.some(edit => edit.field === field && edit.value));
            if (!addingFirstWeight) errors.add(measurement?.weight === null
              ? "For a variant with no weight set, add both Weight and Weight Unit modifications."
              : "Current weight and unit are unavailable. Check inventory access and reload before editing weight.");
          }
        }
      }
    }
    return [...errors];
  }, [selected, modifications, excludedVariantIds, allFields]);

  const priceAudit = useMemo(() => auditExactPrice(selected, excludedVariantIds, modifications, changes), [selected, excludedVariantIds, modifications, changes]);
  const sizeBatchError = useMemo(() => sizeBatchProblem(changes), [changes]);
  const conflictingRows = hasDuplicateChanges(changes);
  const canConfigure = selected.length > 0 && selected.length <= productsPerEdit && (step !== 1 || !selectionBlocked);
  const canPreview = canConfigure && !sizeBatchError && !priceAudit?.blocked && !conflictingRows && modifications.length > 0 && modifications.every(m => isSizePricing(m) || m.value) && sizeErrors.length === 0 && titleValidationErrors.length === 0 && inventoryValidationErrors.length === 0;

  // ── Live preview ──
  const livePreview = useMemo(() => changes.slice(0, 10), [changes]);

  // ── Execution ──
  const handleExecute = () => setShowConfirmDialog(true);

  const confirmExecute = () => {
    if (step !== 3 || !lockedSelection?.scope || conflictingRows || priceAudit?.blocked || sizeBatchError) {
      shopify.toast.show("Select products and review changes before applying", { isError: true });
      return;
    }
    if (sizeErrors.length || titleValidationErrors.length > 0 || inventoryValidationErrors.length > 0) {
      shopify.toast.show(sizeErrors[0] || titleValidationErrors[0] || inventoryValidationErrors[0], { isError: true });
      return;
    }
    setShowConfirmDialog(false);
    if (changes.length === 0) { shopify.toast.show("No changes to apply"); return; }
    setLastChanges(null); // Undo only changes returned by the server, never the requested plan.
    setNetworkError(null);
    setExecutionProgress({ total: changedProductCount });

    // Submit via fetcher (works properly in Shopify embedded apps)
    fetcher.submit(
      { intent: "execute", changes: JSON.stringify(changes), selection: JSON.stringify(lockedSelection.scope), editName: editName || "Bulk Edit" },
      { method: "POST" }
    );
  };

  const handleRevert = () => {
    if (!lastChanges) return;
    fetcher.submit({ intent: "revert", changes: JSON.stringify(lastChanges) }, { method: "POST" });
  };

  useEffect(() => {
    if (fetcher.data?.limitReached) {
      setExecutionProgress(null);
      shopify.toast.show(`Free plan allows up to ${fetcher.data.productsPerEdit || 15} products per edit. Upgrade for unlimited!`, { isError: true });
    }
    if (fetcher.data?.successCount !== undefined && fetcher.data?.intent !== "revert" && !fetcher.data?.reverted && !fetcher.data?.limitReached) {
      // Execute completed — show final results
      setExecutionProgress(null);
      setExecutionResult(fetcher.data);
      setLastChanges(fetcher.data.undoChanges || null);
      setStep(4);
      const warning = fetcher.data.success === false || fetcher.data.historyWarning || fetcher.data.errorCount > 0;
      shopify.toast.show(warning ? "Check the bulk edit results" : `${fetcher.data.successCount} changes applied`, { isError: Boolean(warning) });
    }
    if (fetcher.data?.reverted) {
      if (fetcher.data.errorCount > 0) {
        const message = fetcher.data.errors?.[0]?.errors?.[0] || "Some changes could not be undone. Check the products before retrying.";
        shopify.toast.show(message, { isError: true });
        return;
      }
      shopify.toast.show("Reverted " + fetcher.data.successCount + " changes to original values");
      setExecutionResult(null);
      setLastChanges(null);
      setNetworkError(null);
      clearCheckedTargets();
      navigate("/app/bulk-edit", { replace: true });
    }
    if (fetcher.data?.networkError) {
      setExecutionProgress(null);
      setNetworkError(fetcher.data.message || "The app did not receive a final result.");
      setLastChanges(null);
      setExecutionResult(fetcher.data);
      setStep(4);
    }
  }, [fetcher.data]);

  const isExecuting = fetcher.state !== "idle" || !!executionProgress;

  // ── Field label helper ──
  const fieldLabel = (fieldValue) => {
    const f = allFields.find(fd => fd.value === fieldValue);
    return f ? `${f.icon} ${f.label}` : fieldValue;
  };

  // ── Format display value ──
  const formatValue = (fieldValue, val, unit) => {
    const f = getFieldDef(fieldValue, allFields);
    if (!f) return val || "(empty)";
    if (fieldValue === "tracked") return val === "true" ? "✓ Tracked" : "✗ Not tracked";
    if (fieldValue === "weightUnit") return WEIGHT_UNIT_LABELS[val] || val || "(unavailable)";
    if (["cost", "weight"].includes(fieldValue) && val === "") return "(not set)";
    if (fieldValue === "weight" && unit) return `${val} ${WEIGHT_UNIT_LABELS[unit] || unit}`;
    if (f.category === "numeric") {
      const priceFields = ["price", "compareAtPrice", "cost"];
      if (priceFields.includes(fieldValue)) return `$${val}`;
      // Non-price numeric fields: show plain number
      return val === "" || val === null || val === undefined ? "0" : String(val);
    }
    if (val === "") return "(empty)";
    if (val && val.length > 50) return val.substring(0, 50) + "...";
    return val;
  };

  // ── Impact summary for numeric changes ──
  const priceImpact = useMemo(() => {
    const numericChanges = changes.filter(c => ["price", "compareAtPrice", "cost"].includes(c.field));
    if (numericChanges.length === 0) return null;
    let totalOld = 0, totalNew = 0, increases = 0, decreases = 0, unchanged = 0;
    for (const c of numericChanges) {
      const o = parseFloat(c.oldValue || "0");
      const n = parseFloat(c.newValue);
      totalOld += o;
      totalNew += n;
      if (n > o) increases++;
      else if (n < o) decreases++;
      else unchanged++;
    }
    const rawNetChange = totalNew - totalOld;
    // Format large numbers compactly to prevent overflow
    const formatCompact = (num) => {
      const abs = Math.abs(num);
      if (abs >= 1e15) return (num / 1e12).toFixed(1) + "T";
      if (abs >= 1e12) return (num / 1e12).toFixed(2) + "T";
      if (abs >= 1e9) return (num / 1e9).toFixed(2) + "B";
      if (abs >= 1e6) return (num / 1e6).toFixed(2) + "M";
      if (abs >= 1e5) return (num / 1e3).toFixed(1) + "K";
      return num.toFixed(2);
    };
    const netChange = formatCompact(rawNetChange);
    const pctChange = totalOld > 0 ? ((totalNew - totalOld) / totalOld * 100).toFixed(1) : "0.0";
    const avgOld = numericChanges.length > 0 ? (totalOld / numericChanges.length).toFixed(2) : "0.00";
    const avgNew = numericChanges.length > 0 ? (totalNew / numericChanges.length).toFixed(2) : "0.00";
    const hasPriceFields = numericChanges.some(c => ["price", "compareAtPrice", "cost"].includes(c.field));
    return { netChange, pctChange, avgOld, avgNew, increases, decreases, unchanged, hasPriceFields };
  }, [changes]);

  return (
    <s-page title="Bulk Editor" subtitle="Edit any product field in bulk">
      {/* Global mobile overflow fix */}
      <style dangerouslySetInnerHTML={{ __html: `
        s-page, s-section, s-box { max-width: 100% !important; overflow-x: hidden !important; box-sizing: border-box !important; }
        @keyframes spin { to { transform: rotate(360deg); } }
        @media (max-width: 480px) {
          /* Filter rules: stack vertically on very small screens */
          .filter-rule-row { flex-direction: column !important; align-items: stretch !important; }
          .filter-rule-row select, .filter-rule-row input { min-width: 100% !important; width: 100% !important; }
          /* Modification grids: single column on mobile */
          .mod-grid-2col { grid-template-columns: 1fr !important; }
        }
      ` }} />
      {/* Billing banner */}
      {currentPlan === "free" && (
        <s-box padding="base">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "12px 16px", backgroundColor: "#f0f5ff", borderRadius: "10px", border: "1px solid #c4d7f2", flexWrap: "wrap", gap: "8px" }}>
            <span style={{ fontSize: "14px", color: "#1a3a6b" }}>
              Free plan: up to <strong>{productsPerEdit}</strong> products per edit. Upgrade for unlimited.
            </span>
            <button style={{ ...styles.primaryBtn(true), padding: "6px 16px", fontSize: "13px", whiteSpace: "nowrap" }} onClick={() => navigate("/app/billing")}>View Plans</button>
          </div>
        </s-box>
      )}

      {/* Step indicator */}
      <s-box padding="base">
        <div style={{ display: "flex", justifyContent: "flex-start", alignItems: "center", gap: "2px", flexWrap: "wrap", maxWidth: "100%" }}>
          {[
            { num: 1, label: "Select" },
            { num: 2, label: "Configure" },
            { num: 3, label: "Review" },
          ].map((s, i) => (
            <div key={s.num} style={{ display: "flex", alignItems: "center", gap: "2px" }}>
              <button
                style={styles.stepIndicator(step === s.num, step > s.num, step >= s.num)}
                onClick={() => { if (step > s.num && step < 4 && !isExecuting) setStep(s.num); }}
              >
                <span style={styles.stepNumber(step === s.num, step > s.num)}>
                  {step > s.num ? "✓" : s.num}
                </span>
                <span style={{ whiteSpace: "nowrap" }}>{s.label}</span>
              </button>
              {i < 2 && <span style={{ color: "#babec3", fontSize: "14px" }}>›</span>}
            </div>
          ))}
        </div>
      </s-box>

      {/* ════════════════════ STEP 1: SELECT PRODUCTS ════════════════════ */}
      {step === 1 && (
        <s-section>
          {/* Filter builder - emphasized as primary first action */}
          <s-box padding="base">
            <div style={{ padding: "16px", borderRadius: "12px", border: "2px solid #2c6ecb", backgroundColor: "#f0f7ff", marginBottom: "16px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px" }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "4px" }}>
                    <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: "24px", height: "24px", borderRadius: "50%", backgroundColor: "#2c6ecb", color: "white", fontSize: "12px", fontWeight: 700 }}>1</span>
                    <span style={{ fontWeight: 700, fontSize: "16px", color: "#1a56db" }}>Filter Products First</span>
                  </div>
                  <div style={{ fontSize: "13px", color: "#4b5563", marginLeft: "32px" }}>Narrow down by vendor, type, tags, price, or status — then select from the filtered results below</div>
                </div>
                <div style={{ display: "flex", gap: "8px", flexShrink: 0 }}>
                  {filterRules.length > 0 && (
                    <button onClick={clearAllFilters} style={{ ...styles.secondaryBtn, padding: "8px 14px", fontSize: "13px", color: "#d72c0d" }}>Clear All</button>
                  )}
                  <button onClick={addFilterRule} style={{ ...styles.primaryBtn(true), padding: "10px 20px", fontSize: "14px", fontWeight: 700, boxShadow: "0 2px 6px rgba(44,110,203,0.25)" }}>+ Add Filter</button>
                </div>
              </div>
            </div>

            {filterRules.map((rule, idx) => {
              const ops = getOperatorsForField(rule.field);
              const fieldType = FILTER_FIELDS.find(f => f.value === rule.field)?.type || "text";
              const fieldOptions = FILTER_FIELDS.find(f => f.value === rule.field)?.options || [];
              return (
                <div key={rule.id} className="filter-rule-row" style={styles.filterRule}>
                  <span style={{ fontSize: "12px", fontWeight: 600, color: "#637381", minWidth: "40px" }}>{idx === 0 ? "Where" : "AND"}</span>
                  <select value={rule.field} onChange={(e) => updateFilterRule(rule.id, "field", e.target.value)} style={{ ...styles.select, width: "auto", minWidth: "120px" }}>
                    <optgroup label="Product Fields">
                      {FILTER_FIELDS.filter(f => !f.isMetafield && !isVariantRule({field: f.value})).map(f => <option key={f.value} value={f.value}>{f.label}</option>)}
                    </optgroup>
                    <optgroup label="Variant Fields">
                      {FILTER_FIELDS.filter(f => isVariantRule({field: f.value})).map(f => <option key={f.value} value={f.value}>{f.label}</option>)}
                    </optgroup>
                    <optgroup label="Google Shopping">
                      {FILTER_FIELDS.filter(f => f.isMetafield && f.value.includes("google")).map(f => <option key={f.value} value={f.value}>{f.label}</option>)}
                    </optgroup>
                    <optgroup label="Meta / Facebook">
                      {FILTER_FIELDS.filter(f => f.isMetafield && f.value.includes("facebook")).map(f => <option key={f.value} value={f.value}>{f.label}</option>)}
                    </optgroup>
                  </select>
                  <select value={rule.operator} onChange={(e) => updateFilterRule(rule.id, "operator", e.target.value)} style={{ ...styles.select, width: "auto", minWidth: "140px" }}>
                    {ops.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                  {!["is_empty", "is_not_empty"].includes(rule.operator) && (
                    fieldType === "select" ? (
                      <select value={rule.value} onChange={(e) => updateFilterRule(rule.id, "value", e.target.value)} style={{ ...styles.select, width: "auto", minWidth: "120px" }}>
                        <option value="">Select...</option>
                        {fieldOptions.map(o => <option key={o} value={o}>{o}</option>)}
                      </select>
                    ) : (
                      <div style={{ position: "relative" }}>
                        <input
                          type={fieldType === "number" ? "number" : "text"}
                          placeholder={rule.field === "tags" ? "Type a tag..." : "Value..."}
                          value={rule.value}
                          onChange={(e) => {
                            updateFilterRule(rule.id, "value", e.target.value);
                            if (rule.field === "tags") {
                              updateTagSuggestions(e.target.value);
                              setShowTagSuggestions(rule.id);
                            }
                          }}
                          onFocus={() => {
                            if (rule.field === "tags") {
                              updateTagSuggestions(rule.value);
                              setShowTagSuggestions(rule.id);
                            }
                          }}
                          onBlur={() => setTimeout(() => setShowTagSuggestions(null), 200)}
                          style={{ ...styles.input, width: "auto", minWidth: "120px" }}
                        />
                        {rule.field === "tags" && showTagSuggestions === rule.id && tagSuggestions.length > 0 && (
                          <div style={{ position: "absolute", top: "100%", left: 0, right: 0, zIndex: 100, backgroundColor: "white", border: "1px solid #c4cdd5", borderRadius: "8px", boxShadow: "0 4px 12px rgba(0,0,0,0.15)", maxHeight: "180px", overflowY: "auto", marginTop: "2px" }}>
                            {tagSuggestions.map(tag => (
                              <div
                                key={tag}
                                onMouseDown={(e) => {
                                  e.preventDefault();
                                  updateFilterRule(rule.id, "value", tag);
                                  setShowTagSuggestions(null);
                                  setTagSuggestions([]);
                                }}
                                style={{ padding: "8px 12px", cursor: "pointer", fontSize: "13px", color: "#202223", borderBottom: "1px solid #f1f2f3" }}
                                onMouseEnter={(e) => e.target.style.backgroundColor = "#f0f5ff"}
                                onMouseLeave={(e) => e.target.style.backgroundColor = "white"}
                              >
                                {tag}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  )}
                  {rule.operator === "between" && (
                    <>
                      <span style={{ fontSize: "12px", color: "#637381" }}>and</span>
                      <input type="number" placeholder="Max..." value={rule.value2} onChange={(e) => updateFilterRule(rule.id, "value2", e.target.value)} style={{ ...styles.input, width: "auto", minWidth: "80px" }} />
                    </>
                  )}
                  <button onClick={() => removeFilterRule(rule.id)} style={{ border: "none", background: "none", cursor: "pointer", color: "#bf0711", fontSize: "16px", padding: "4px" }}>✕</button>
                </div>
              );
            })}

            {filterRules.length > 0 && (
              <div style={{ fontSize: "12px", color: "#637381", marginTop: "6px", display: "flex", alignItems: "center", gap: "6px" }}>
                {unfinishedFilters ? (
                  <span>Finish or remove the incomplete filter before selecting products.</span>
                ) : isSearching ? (
                  <><span style={{ display: "inline-block", width: "12px", height: "12px", border: "2px solid #2c6ecb", borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.8s linear infinite" }} /> Searching across all products...</>
                ) : (
                  <>{activeRules(filterRules).length ? `${activeRules(filterRules).length} active filter${activeRules(filterRules).length === 1 ? "" : "s"} · ` : ""}{filtered.length} of {products.length} loaded products match · {catalog.matchIds.size} eligible variants</>
                )}
              </div>
            )}
          </s-box>

          {productSourceError && (
            <s-box padding="base">
              <div role="alert" style={{ padding: "12px 14px", backgroundColor: "#fff4e5", border: "1px solid #f5d680", borderRadius: "8px", fontSize: "13px" }}>
                {productSourceError} Selection is disabled until products are loaded successfully.
                <button onClick={() => revalidator.revalidate()} disabled={revalidator.state !== "idle"} style={{ ...styles.secondaryBtn, marginLeft: "8px" }}>
                  {revalidator.state !== "idle" ? "Retrying..." : "Retry product loading"}
                </button>
              </div>
            </s-box>
          )}

          {/* Select all */}
          <s-box padding="base">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
              <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer" }}>
                <input type="checkbox" checked={allChecked} disabled={selectionBlocked || !filtered.length} onChange={toggleAll} style={{ width: "18px", height: "18px" }} />
                <span style={{ fontWeight: 600, fontSize: "14px" }}>
                  {allChecked ? "Deselect All" : "Select All"} ({filtered.length})
                </span>
              </label>
              <div style={{ display: "flex", gap: "12px", fontSize: "13px", color: "#637381" }}>
                <span>{selected.length} selected</span>
                <span>{totalVariants} variant{totalVariants !== 1 ? "s" : ""}</span>
              </div>
            </div>
          </s-box>

          {/* Loaded subset is explicit until the complete source is acquired. */}
          {hasMore && serverFilteredProducts === null && (
            <s-box padding="base">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "10px 14px", backgroundColor: "#f0f5ff", borderRadius: "10px", border: "1px solid #c4d7f2", flexWrap: "wrap", gap: "8px" }}>
                <span style={{ fontSize: "13px", color: "#1a3a6b" }}>
                  Showing {products.length} of {totalProductCount} products
                </span>
                <button
                  onClick={loadAllProducts}
                  disabled={isLoadingMore || isSearching}
                  style={{ ...styles.primaryBtn(!isLoadingMore && !isSearching), padding: "8px 16px", fontSize: "13px", whiteSpace: "nowrap" }}
                >
                  {isLoadingMore || isSearching ? "Loading remaining products..." : `Load All ${totalProductCount} Products`}
                </button>
              </div>
            </s-box>
          )}

          {/* Variant filter info banner */}
          {catalog.hasVariantRules && (
            <div style={{ padding: "8px 14px", backgroundColor: "#f0f5ff", border: "1px solid #c4d7f2", borderRadius: "8px", marginBottom: "8px", fontSize: "12px", color: "#1a3a6b" }}>
              Only variants matching every variant filter can be selected. Use Show variants to check individual matches.
            </div>
          )}

          {/* Product list */}
          <div style={{ maxHeight: "520px", overflowY: "auto", overflowX: "hidden", border: "1px solid #e1e3e5", borderRadius: "10px" }}>
            {filtered.map((product) => {
              const sel = selectedIds.has(product.id);
              const variants = product.variants?.edges || [];
              const vc = variants.length;
              const eligible = variants.filter(({node}) => catalog.matchIds.has(node.id));
              const includedVc = eligible.filter(({node}) => checkedVariants.has(node.id)).length;
              const img = product.featuredMedia?.preview?.image?.url;
              const prices = eligible.map(({node}) => Number(node.price)).filter(Number.isFinite);
              const low = Math.min(...prices), high = Math.max(...prices);
              const priceDisplay = prices.length ? (low === high ? `$${low.toFixed(2)}` : `$${low.toFixed(2)} – $${high.toFixed(2)}`) : "";
              const isExpanded = expandedProducts.has(product.id);
              return (
                <div key={product.id}>
                  <div style={styles.productRow(sel)} onClick={() => toggleProduct(product)}>
                    <input type="checkbox" aria-label={`Select ${product.title}`} disabled={selectionBlocked} checked={sel} onClick={e => e.stopPropagation()} onChange={() => toggleProduct(product)} style={{ width: "18px", height: "18px", cursor: "pointer", flexShrink: 0 }} />
                    {img ? (
                      <img src={img} alt="" style={{ width: "36px", height: "36px", borderRadius: "6px", objectFit: "cover", flexShrink: 0, border: "1px solid #e1e3e5" }} />
                    ) : (
                      <div style={{ width: "36px", height: "36px", borderRadius: "6px", backgroundColor: "#f1f2f3", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", fontSize: "16px", color: "#babec3" }}>📦</div>
                    )}
                    <div style={{ flex: 1, minWidth: 0, overflow: "hidden" }}>
                      <div style={{ fontWeight: 600, fontSize: "13px", color: "#202223", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{product.title}</div>
                      <div style={{ fontSize: "11px", color: "#637381", display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "2px" }}>
                        <span>{catalog.hasVariantRules ? `${eligible.length}/${vc} variants match` : `${vc} variant${vc !== 1 ? "s" : ""}`}{sel ? ` · ${includedVc} selected` : ""}</span>
                        {product.vendor && <span>· {product.vendor}</span>}
                      </div>
                    </div>
                    <div style={{ textAlign: "right", flexShrink: 0, minWidth: "80px" }}>
                      <div style={{ fontWeight: 600, fontSize: "12px", color: "#202223", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: "120px", marginLeft: "auto" }}>{priceDisplay}</div>
                      <span style={styles.badge(product.status === "ACTIVE" ? "success" : product.status === "DRAFT" ? "warning" : "default")}>
                        {product.status.charAt(0) + product.status.slice(1).toLowerCase()}
                      </span>
                    </div>
                    {vc > 1 && <button type="button" aria-expanded={isExpanded} aria-label={`${isExpanded ? "Hide" : "Show"} variants for ${product.title}`} style={styles.secondaryBtn} onClick={e => { e.stopPropagation(); toggleExpandProduct(product.id); }}>{isExpanded ? "Hide variants" : "Show variants"}</button>}
                  </div>
                  {isExpanded && (
                    <div style={{ paddingLeft: "54px", paddingRight: "12px", paddingBottom: "8px", backgroundColor: sel ? "#f8fafe" : "#fff" }}>
                      {variants.map((edge) => {
                        const v = edge.node;
                        const matches = catalog.matchIds.has(v.id);
                        const included = matches && sel && checkedVariants.has(v.id);
                        return (
                          <div key={v.id} style={{ display: "flex", alignItems: "center", gap: "8px", padding: "4px 8px", borderRadius: "6px", backgroundColor: included ? "#eef6ff" : "#f9fafb", marginBottom: "3px", opacity: included ? 1 : 0.6 }} onClick={() => toggleVariant(product, v.id)}>
                            <input type="checkbox" aria-label={`Select variant ${v.title} of ${product.title}`} disabled={!matches || selectionBlocked} checked={included} onClick={e => e.stopPropagation()} onChange={() => toggleVariant(product, v.id)} style={{ width: "14px", height: "14px", cursor: "pointer" }} />
                            <span style={{ fontSize: "12px", fontWeight: included ? 600 : 400, color: included ? "#202223" : "#637381" }}>{v.title}</span>
                            <span style={{ fontSize: "11px", color: "#637381", marginLeft: "auto" }}>${v.price}</span>
                            {catalog.hasVariantRules && <span style={{ fontSize: "10px", color: "#637381" }}>{matches ? "Matches filters" : "Outside filters"}</span>}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
            {filtered.length === 0 && (
              <div style={{ padding: "60px 20px", textAlign: "center" }}>
                <div style={{ fontSize: "32px", marginBottom: "8px" }}>🔍</div>
                <div style={{ fontSize: "15px", color: "#637381" }}>{selectionBlocked ? (unfinishedFilters ? "Finish or remove the incomplete filter" : productSourceError ? "Product results unavailable" : "Checking products against your filters…") : "No products match your filters"}</div>
              </div>
            )}
          </div>

          <div style={{ backgroundColor: "#fff", borderTop: "1px solid #e1e3e5", padding: "12px 16px", marginTop: "12px", marginBottom: "100px" }}>
            {productsPerEdit !== Infinity && selected.length > productsPerEdit && (
              <div style={{ padding: "10px 14px", backgroundColor: "#fff4e5", border: "1px solid #f5d680", borderRadius: "8px", marginBottom: "10px", fontSize: "13px", color: "#916a00" }}>
                ⚠️ Free plan allows up to <strong>{productsPerEdit}</strong> products per edit. You have <strong>{selected.length}</strong> selected. Please deselect some products or <span onClick={() => navigate("/app/billing")} style={{ color: "#2c6ecb", fontWeight: 600, cursor: "pointer", textDecoration: "underline" }}>upgrade your plan</span> for unlimited edits.
              </div>
            )}
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
              <div style={{ fontSize: "13px", color: "#637381" }}>
                {selected.length > 0 ? `Ready to configure ${selected.length} product${selected.length !== 1 ? "s" : ""}` : "Select at least one product to continue"}
              </div>
              <button style={{ ...styles.primaryBtn(canConfigure), whiteSpace: "nowrap" }} onClick={configure} disabled={!canConfigure}>
                Continue to Configure →
              </button>
            </div>
          </div>
        </s-section>
      )}

      {/* ════════════════════ STEP 2: CONFIGURE ════════════════════ */}
      {step === 2 && (
        <s-section>
          <s-box padding="base">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "8px" }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 700, fontSize: "16px", color: "#202223" }}>Add Modifications</div>
                <div style={{ fontSize: "13px", color: "#637381", marginTop: "4px" }}>
                  Editing {selected.length} product{selected.length !== 1 ? "s" : ""} ({totalVariants} variant{totalVariants !== 1 ? "s" : ""})
                </div>
              </div>
              <button style={{ ...styles.secondaryBtn, whiteSpace: "nowrap", flexShrink: 0 }} onClick={() => setStep(1)}>← Change Selection</button>
            </div>
          </s-box>

          {/* Modifications */}
          <s-box padding="base">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "12px", flexWrap: "wrap", gap: "8px" }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: "15px", color: "#202223" }}>Modifications</div>
                <div style={{ fontSize: "12px", color: "#637381" }}>Add one or more field changes to apply to selected products</div>
              </div>
              <div style={{display:"flex", flexWrap:"wrap", gap:"8px"}}>
                <button type="button" style={styles.secondaryBtn} onClick={addSizePricing}>Set prices by size</button>
                <button onClick={() => { addMod(); setActivePreset(null); }} style={{ ...styles.primaryBtn(true), whiteSpace: "nowrap", flexShrink: 0 }}>+ Add Modification</button>
              </div>
            </div>

            {modifications.length === 0 ? (
              <div style={{ display: "flex", gap: "20px", flexWrap: "wrap" }}>
                <div style={{ flex: "1 1 300px", textAlign: "center", padding: "40px 20px", border: "2px dashed #d2d5d8", borderRadius: "12px", backgroundColor: "#fafbfb" }}>
                  <div style={{ fontSize: "32px", marginBottom: "8px" }}>⚡</div>
                  <div style={{ fontSize: "15px", fontWeight: 600, marginBottom: "4px" }}>Add a modification to get started</div>
                  <div style={{ fontSize: "13px", color: "#637381", marginBottom: "16px" }}>Edit any product field: price, title, vendor, tags, status, metafields, and more</div>
                  <button onClick={() => { addMod(); setActivePreset(null); }} style={styles.primaryBtn(true)}>Add Modifications</button>
                  <div style={{ marginTop: "16px", display: "flex", gap: "6px", flexWrap: "wrap", justifyContent: "center" }}>
                    {QUICK_PRESETS.slice(0, 4).map((preset, idx) => (
                      <button key={idx} style={{ ...styles.presetBtn(activePreset === idx), padding: "8px 12px", minWidth: "60px" }} onClick={() => applyPreset(preset, idx)} title={preset.description || preset.label}>
                        <span style={{ fontSize: "16px" }}>{preset.icon}</span>
                        <span style={{ fontSize: "11px" }}>{preset.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
                <div style={{ flex: "0 0 260px", padding: "16px", borderRadius: "12px", backgroundColor: "#f8fafb", border: "1px solid #e8ecf0" }}>
                  <div style={{ fontWeight: 700, fontSize: "13px", color: "#374151", marginBottom: "10px" }}>💡 Example Use Cases</div>
                  <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                    {[
                      "Update prices across products",
                      "Change product templates by category",
                      "Update weights filtered by title & variant",
                      "Bulk add/remove tags for collections & FB Product Sets",
                      "Edit Google Custom Tags for Merchant",
                      "Flash sale: drop prices & adjust compare-at",
                    ].map((ex, i) => (
                      <div key={i} style={{ fontSize: "12px", color: "#4b5563", padding: "6px 8px", backgroundColor: "white", borderRadius: "6px", border: "1px solid #e8ecf0" }}>
                        {ex}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              modifications.map((mod, idx) => {
                const fieldDef = getFieldDef(mod.field, allFields);
                const changeTypes = getChangeTypes(mod.field, allFields);
                const isNumeric = fieldDef?.category === "numeric";
                const isSelect = fieldDef?.category === "select";
                const isFindReplace = mod.type === "find_replace";
                const isTextSearch = ["find_replace", "remove_from_end", "remove_from_beginning"].includes(mod.type);
                const isHandle = mod.field === "handle";

                return (
                  <div key={mod.id} style={{ ...styles.card, borderLeft: "3px solid #2c6ecb" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
                      <div style={{ fontWeight: 600, fontSize: "14px", color: "#2c6ecb" }}>
                        {fieldDef?.icon || "📝"} {fieldDef?.label || mod.field} — Modification {idx + 1}
                        <span style={{ fontSize: "11px", color: "#637381", fontWeight: 400, marginLeft: "8px" }}>
                          ({fieldDef?.level === "product" ? "product-level" : "per variant"})
                        </span>
                      </div>
                      <button onClick={() => { removeMod(mod.id); setActivePreset(null); }} style={{ border: "none", background: "none", cursor: "pointer", color: "#bf0711", fontSize: "20px", padding: "4px 8px" }}>✕</button>
                    </div>

                    <div className="mod-grid-2col" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
                      <div>
                        <div style={{ fontSize: "13px", fontWeight: 600, marginBottom: "4px" }}>Field to Edit</div>
                        <select value={mod.field} onChange={(e) => { updateMod(mod.id, "field", e.target.value); setActivePreset(null); }} style={styles.select}>
                          <optgroup label="Pricing (per variant)">
                            <option value="price">Price</option>
                            <option value="compareAtPrice">Compare-at Price</option>
                          </optgroup>
                          <optgroup label="Variant Fields">
                            <option value="variantTitle">Variant Title</option>
                            <option value="sku">SKU</option>
                            <option value="barcode">Barcode</option>
                            <option value="cost">Cost per item</option>
                            <option value="weight">Weight</option>
                            <option value="weightUnit">Weight Unit</option>
                            <option value="inventoryQuantity">Inventory Quantity</option>
                            <option value="tracked">Inventory Tracked</option>
                          </optgroup>
                          <optgroup label="Product Fields">
                            <option value="title">Title</option>
                            <option value="handle">Handle (URL)</option>
                            <option value="vendor">Vendor</option>
                            <option value="productType">Product Type</option>
                            <option value="tags">Tags</option>
                            <option value="status">Status</option>
                            <option value="templateSuffix">Product Template</option>
                          </optgroup>
                          {metafieldGroups.google.length > 0 && (
                            <optgroup label="🔍 Google Shopping">
                              {metafieldGroups.google.map(f => <option key={f.value} value={f.value}>{f.label}</option>)}
                            </optgroup>
                          )}
                          {metafieldGroups.facebook.length > 0 && (
                            <optgroup label="📘 Meta / Facebook">
                              {metafieldGroups.facebook.map(f => <option key={f.value} value={f.value}>{f.label}</option>)}
                            </optgroup>
                          )}
                          {metafieldGroups.custom.length > 0 && (
                            <optgroup label="🏷 Custom Metafields">
                              {metafieldGroups.custom.map(f => <option key={f.value} value={f.value}>{f.label}</option>)}
                            </optgroup>
                          )}
                        </select>
                      </div>
                      <div>
                        <div style={{ fontSize: "13px", fontWeight: 600, marginBottom: "4px" }}>Change Type</div>
                        <select value={mod.type} onChange={(e) => { updateMod(mod.id, "type", e.target.value); setActivePreset(null); }} style={styles.select}>
                          {changeTypes.map(ct => <option key={ct.value} value={ct.value}>{ct.label}</option>)}
                        </select>
                      </div>
                    </div>

                    {mod.field === "variantTitle" && (
                      <div style={{ fontSize: "12px", color: "#637381", marginTop: "10px" }}>
                        Shopify builds Variant Title from option values. For multiple options, keep their order and separate them with &quot; / &quot; (for example, Blue / Large). Search/Replace, add text, and remove text work on the existing title. This changes only selected variants, not the product title or option names. Blank titles and duplicate option combinations are not allowed.
                      </div>
                    )}
                    {mod.field === "cost" && (
                      <div style={{ fontSize: "12px", color: "#637381", marginTop: "10px" }}>
                        Sets cost per item in your shop currency, only for selected variants. Existing blank costs can be set to a number, including 0.
                      </div>
                    )}
                    {["weight", "weightUnit"].includes(mod.field) && (
                      <div style={{ fontSize: "12px", color: "#637381", marginTop: "10px" }}>
                        Weight is stored per variant. Weight changes the number and keeps its current unit. Weight Unit changes the unit and keeps the number, without conversion. Add both modifications to set a new number and unit together. Only selected variants are updated; the store default unit is unchanged.
                      </div>
                    )}

                    {isSizePricing(mod) ? <SizePriceEditor catalog={sizeCatalog} mod={mod}
                      onOptionChange={key => updateMod(mod.id, "sizeOptionKey", key)}
                      onPriceChange={(key, raw) => setSizePrice(mod.id, key, raw)} /> :
                    <div className="mod-grid-2col" style={{ display: "grid", gridTemplateColumns: isFindReplace ? "1fr 1fr" : isNumeric ? "1fr 1fr" : "1fr", gap: "12px", marginTop: "12px" }}>
                      <div>
                        <div style={{ fontSize: "13px", fontWeight: 600, marginBottom: "4px" }}>
                          {isFindReplace ? "Find" : "Value"} {isNumeric && mod.type.includes("percent") ? "(%)" : (mod.field === "price" || mod.field === "compareAtPrice" || mod.field === "cost") ? "($)" : ""}
                        </div>
                        {isSelect ? (
                          <select value={mod.value} onChange={(e) => { updateMod(mod.id, "value", e.target.value); setActivePreset(null); }} style={styles.select}>
                            <option value="">Select...</option>
                            {(fieldDef.options || []).map(o => <option key={o} value={o}>{mod.field === "weightUnit" ? `${WEIGHT_UNIT_LABELS[o]} (${o.toLowerCase()})` : mod.field === "tracked" ? (o === "true" ? "✓ Track quantity" : "✗ Don't track quantity") : o}</option>)}
                          </select>
                        ) : (
                          <input
                            type={isNumeric ? "number" : "text"}
                            placeholder={isNumeric ? (mod.type.includes("percent") ? "e.g., 10" : mod.field === "weight" ? "e.g., 1.5" : mod.field === "inventoryQuantity" ? "e.g., 100" : mod.type === "exact" ? "e.g., 29.99" : "e.g., 5.00") : mod.field === "tags" ? "e.g., sale, clearance" : "Enter value..."}
                            value={mod.value}
                            onChange={(e) => { updateMod(mod.id, "value", e.target.value); setActivePreset(null); }}
                            style={styles.input}
                            min={isNumeric ? "0" : undefined}
                            step={isNumeric ? (mod.type.includes("percent") ? "1" : "0.01") : undefined}
                          />
                        )}
                        {isNumeric && mod.type === "exact" && parseFloat(mod.value) < 0 && ["price", "compareAtPrice", "cost"].includes(mod.field) && (
                          <div style={{ fontSize: "12px", color: "#d72c0d", marginTop: "4px" }}>
                            Price cannot be negative. Value will be set to $0.00.
                          </div>
                        )}
                        {isNumeric && mod.type === "decrease_percent" && parseFloat(mod.value) > 100 && ["price", "compareAtPrice", "cost"].includes(mod.field) && (
                          <div style={{ fontSize: "12px", color: "#b98900", marginTop: "4px" }}>
                            Decrease exceeds 100%. Prices will be set to $0.00.
                          </div>
                        )}
                      </div>
                      {isFindReplace && (
                        <div>
                          <div style={{ fontSize: "13px", fontWeight: 600, marginBottom: "4px" }}>Replace with</div>
                          <input type="text" placeholder="Replacement text..." value={mod.value2 || ""} onChange={(e) => updateMod(mod.id, "value2", e.target.value)} style={styles.input} />
                        </div>
                      )}
                      {isNumeric && !isFindReplace && (mod.field === "price" || mod.field === "compareAtPrice" || mod.field === "cost") && (
                        <div>
                          <div style={{ fontSize: "13px", fontWeight: 600, marginBottom: "4px" }}>Rounding</div>
                          <select value={mod.rounding} onChange={(e) => { updateMod(mod.id, "rounding", e.target.value); setActivePreset(null); }} style={styles.select}>
                            <option value="none">No rounding (exact result)</option>
                            <option value="99">Round to X.99</option>
                            <option value="95">Round to X.95</option>
                            <option value="whole">Round to whole number</option>
                          </select>
                        </div>
                      )}
                    </div>}

                    {/* Size pricing sets only the reviewed selling prices. */}
                    {mod.field === "price" && !isSizePricing(mod) && (
                      <div style={{ marginTop: "12px" }}>
                        <div
                          onClick={() => updateMod(mod.id, "_compareAtExpanded", !mod._compareAtExpanded)}
                          style={{ display: "flex", justifyContent: "space-between", alignItems: "center", cursor: "pointer", padding: "8px 0", borderTop: "1px solid #e1e3e5" }}
                        >
                          <span style={{ fontSize: "13px", fontWeight: 600, color: "#2c6ecb" }}>Modifications to Compare-at price</span>
                          <span style={{ fontSize: "16px", color: "#2c6ecb", transform: mod._compareAtExpanded ? "rotate(180deg)" : "rotate(0deg)", transition: "transform 0.2s" }}>▼</span>
                        </div>
                        {mod._compareAtExpanded && (
                          <div style={{ padding: "10px 0", display: "flex", flexWrap: "wrap", gap: "12px", alignItems: "flex-start" }}>
                            <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer", fontSize: "13px" }}>
                              <input type="radio" name={`compareAt-${mod.id}`} value="none" checked={mod.compareAtOption === "none"} onChange={() => updateMod(mod.id, "compareAtOption", "none")} style={{ accentColor: "#2c6ecb" }} />
                              Don't modify the Compare-at Price
                            </label>
                            <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer", fontSize: "13px" }}>
                              <input type="radio" name={`compareAt-${mod.id}`} value="current" checked={mod.compareAtOption === "current"} onChange={() => updateMod(mod.id, "compareAtOption", "current")} style={{ accentColor: "#2c6ecb" }} />
                              Set the compare-at price to the current price
                            </label>
                            <label style={{ display: "flex", alignItems: "flex-start", gap: "6px", cursor: "pointer", fontSize: "13px" }}>
                              <input type="radio" name={`compareAt-${mod.id}`} value="fixed" checked={mod.compareAtOption === "fixed"} onChange={() => updateMod(mod.id, "compareAtOption", "fixed")} style={{ accentColor: "#2c6ecb", marginTop: "2px" }} />
                              <div>
                                Set the compare-at price to a fixed value
                                {mod.compareAtOption === "fixed" && (
                                  <input type="number" value={mod.compareAtValue} onChange={(e) => updateMod(mod.id, "compareAtValue", e.target.value)} placeholder="100" style={{ ...styles.input, marginTop: "6px", width: "120px", display: "block" }} />
                                )}
                              </div>
                            </label>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Case-insensitive checkbox for text search operations */}
                    {isTextSearch && (
                      <div style={{ marginTop: "10px" }}>
                        <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer", fontSize: "13px" }}>
                          <input type="checkbox" checked={mod.caseInsensitive !== false} onChange={(e) => updateMod(mod.id, "caseInsensitive", e.target.checked)} style={{ width: "16px", height: "16px", accentColor: "#2c6ecb" }} />
                          Case-insensitive search
                        </label>
                      </div>
                    )}

                    {/* Handle-specific options */}
                    {isHandle && (
                      <div style={{ marginTop: "10px", padding: "10px", backgroundColor: "#f6f6f7", borderRadius: "6px", border: "1px solid #e1e3e5" }}>
                        <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer", fontSize: "13px", marginBottom: "8px" }}>
                          <input type="checkbox" checked={mod.createRedirect !== false} onChange={(e) => updateMod(mod.id, "createRedirect", e.target.checked)} style={{ width: "16px", height: "16px", accentColor: "#2c6ecb" }} />
                          Create web redirects to the new handles
                        </label>
                        <div style={{ fontSize: "11px", color: "#637381", marginLeft: "24px" }}>
                          Old URLs will automatically redirect to the new handle. Requires <code>read_content</code> + <code>write_content</code> scopes.
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </s-box>

          {sizeBatchError && <s-box padding="base"><div role="alert" style={styles.card}>{sizeBatchError}</div></s-box>}
          {sizeErrors.length > 0 && <s-box padding="base"><div role="status" style={{...styles.card, borderLeft:"3px solid #b98900"}}>{[...new Set(sizeErrors)].join(" ")}</div></s-box>}
          {conflictingRows && <s-box padding="base"><div role="alert" style={{ ...styles.card, borderLeft: "3px solid #d72c0d" }}>Two modifications change the same field on the same item. Remove one before reviewing.</div></s-box>}
          {titleValidationErrors.length > 0 && (
            <s-box padding="base">
              <div role="alert" style={{ ...styles.card, border: "1px solid #d72c0d", color: "#d72c0d" }}>
                <strong>Check Variant Title changes</strong>
                {titleValidationErrors.map(message => <div key={message} style={{ marginTop: "6px", fontSize: "13px" }}>{message}</div>)}
              </div>
            </s-box>
          )}

          {inventoryValidationErrors.length > 0 && (
            <s-box padding="base">
              <div role="alert" style={{ ...styles.card, border: "1px solid #d72c0d", color: "#d72c0d" }}>
                <strong>Check cost / weight changes</strong>
                {inventoryValidationErrors.map(message => <div key={message} style={{ marginTop: "6px", fontSize: "13px" }}>{message}</div>)}
              </div>
            </s-box>
          )}

          <s-box padding="base"><SelectedProductsPanel selected={selected} excludedVariantIds={excludedVariantIds} changes={changes} /></s-box>
          {priceAudit && <s-box padding="base"><ExactPriceAudit audit={priceAudit} /></s-box>}

          {/* Live Preview */}
          {livePreview.length > 0 && (
            <s-box padding="base">
              <div style={{ ...styles.card, borderLeft: "3px solid #2c6ecb", backgroundColor: "#f9fafb" }}>
                <div style={{ fontWeight: 600, fontSize: "14px", color: "#2c6ecb", marginBottom: "10px" }}>
                  👁 Live Preview — How fields will change
                </div>
                <div style={{ borderRadius: "8px", border: "1px solid #e1e3e5", overflow: "hidden", maxWidth: "100%" }}>
                  <div style={{ display: "flex", padding: "8px 10px", backgroundColor: "#f6f6f7", fontSize: "11px", fontWeight: 700, color: "#637381", textTransform: "uppercase", letterSpacing: "0.5px" }}>
                    <div style={{ flex: 2, minWidth: 0 }}>Product</div>
                    <div style={{ flex: 1, textAlign: "center", minWidth: 0 }}>Field</div>
                    <div style={{ flex: 2, textAlign: "right", minWidth: 0 }}>Change</div>
                  </div>
                  {livePreview.map((item, i) => (
                    <div key={i} style={{ display: "flex", alignItems: "center", padding: "8px 10px", borderBottom: "1px solid #f1f2f3", fontSize: "12px" }}>
                      <div style={{ flex: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>
                        <span style={{ fontWeight: 600 }}>{item.productTitle}</span>
                        {item.variantTitle && item.variantTitle !== "Default Title" && <span style={{ color: "#637381" }}> — {item.variantTitle}</span>}
                      </div>
                      <div style={{ flex: 1, textAlign: "center", minWidth: 0 }}>
                        <span style={styles.badge("default")}>{getFieldDef(item.field)?.label || item.field}</span>
                      </div>
                      <div style={{ flex: 2, textAlign: "right", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        <span style={{ textDecoration: "line-through", color: "#8c9196" }}>{formatValue(item.field, item.oldValue, item.oldUnit)}</span>
                        <span style={{ color: "#8c9196", margin: "0 4px" }}>→</span>
                        <span style={{ fontWeight: 700, color: "#202223" }}>{formatValue(item.field, item.newValue, item.newUnit)}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </s-box>
          )}

          {/* Navigation */}
          {/* Name Bulk Edit */}
          <s-box padding="base">
            <div style={styles.card}>
              <div style={{ marginBottom: "4px", fontWeight: 600, fontSize: "13px" }}>Name Bulk Edit (optional)</div>
              <input type="text" placeholder="e.g., Summer Sale, Vendor Update, Tag Cleanup" value={editName} onChange={(e) => setEditName(e.target.value)} style={styles.input} />
            </div>
          </s-box>

          <div style={{ padding: "12px 16px", marginBottom: "100px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
              <button style={styles.secondaryBtn} onClick={() => setStep(1)}>← Back</button>
              <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                {!canPreview && !sizeBatchError && !priceAudit?.blocked && !conflictingRows && !sizeErrors.length && modifications.length > 0 && titleValidationErrors.length === 0 && inventoryValidationErrors.length === 0 && (
                  <span style={{ fontSize: "13px", color: "#d72c0d" }}>Enter a value for all modifications</span>
                )}
                <button style={{ ...styles.primaryBtn(canPreview), whiteSpace: "nowrap" }} onClick={() => canPreview && setStep(3)} disabled={!canPreview}>
                  Review Changes →
                </button>
              </div>
            </div>
          </div>
        </s-section>
      )}

      {/* ════════════════════ STEP 3: REVIEW & EXECUTE ════════════════════ */}
      {step === 3 && (
        <s-section>
          <s-box padding="base">
            <div style={{ fontWeight: 700, fontSize: "16px", color: "#202223" }}>Review & Execute</div>
            <div style={{ fontSize: "13px", color: "#637381", marginTop: "4px" }}>Double-check everything before applying changes. You can undo after execution.</div>
            <div style={{ marginTop: "8px", fontSize: "13px", color: "#637381" }}>
              {selected.length} product{selected.length !== 1 ? "s" : ""} selected • {changedProductCount} to update • {unchangedProductCount} unchanged • {totalVariants} variant{totalVariants !== 1 ? "s" : ""} included • {modifications.length} modification{modifications.length !== 1 ? "s" : ""} configured
            </div>
          </s-box>

          {/* Active Filters - only show when filters have actual values */}
          {lockedSelection?.rules?.length > 0 && (
            <s-box padding="base">
              <div style={{ fontWeight: 600, fontSize: "14px", marginBottom: "8px" }}>🔍 Active Filters</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                {lockedSelection.rules.map((rule, idx) => {
                  const fieldDef2 = FILTER_FIELDS.find(f => f.value === rule.field);
                  const ops = getOperatorsForField(rule.field);
                  const opDef = ops.find(o => o.value === rule.operator);
                  return (
                    <span key={rule.id} style={{ display: "inline-flex", alignItems: "center", gap: "4px", padding: "6px 12px", borderRadius: "20px", backgroundColor: "#e8f0fe", border: "1px solid #c4d7f2", fontSize: "13px", color: "#1a3a6b" }}>
                      {idx > 0 && <span style={{ fontWeight: 600, marginRight: "2px" }}>AND</span>}
                      <span style={{ fontWeight: 600 }}>{fieldDef2?.label || rule.field}</span>
                      <span>{opDef?.label || rule.operator}</span>
                      {rule.value && <span style={{ fontWeight: 700 }}>"{rule.value}"</span>}
                      {rule.value2 && <span> and <span style={{ fontWeight: 700 }}>"{rule.value2}"</span></span>}
                    </span>
                  );
                })}
              </div>
            </s-box>
          )}

          <s-box padding="base"><SelectedProductsPanel selected={selected} excludedVariantIds={excludedVariantIds} changes={changes} /></s-box>
          {priceAudit && <s-box padding="base"><ExactPriceAudit audit={priceAudit} /></s-box>}

          {/* Notice when some selected products have no changes (BUG-029) */}
          {changes.length > 0 && unchangedProductCount > 0 && (
            <s-box padding="base">
              <div style={{ padding: "12px 16px", backgroundColor: "#f0f5ff", border: "1px solid #c4d7f2", borderRadius: "10px" }}>
                <div style={{ fontWeight: 700, color: "#1a3a6b", marginBottom: "4px", fontSize: "13px" }}>
                  {unchangedProductCount} selected product{unchangedProductCount !== 1 ? "s" : ""} unchanged
                </div>
                <div style={{ fontSize: "12px", color: "#4a5568", lineHeight: "1.5" }}>
                  You selected {selected.length} products, but only {changedProductCount} will be updated. The remaining products have no applicable changes for the configured modifications and included variants.
                </div>
              </div>
            </s-box>
          )}

          {/* Diagnostic when 0 changes */}
          {!priceAudit && changes.length === 0 && selected.length > 0 && modifications.length > 0 && (
            <s-box padding="base">
              <div style={{ padding: "16px", backgroundColor: "#fff8e6", border: "1px solid #f5d680", borderRadius: "10px" }}>
                <div style={{ fontWeight: 700, color: "#916a00", marginBottom: "8px" }}>⚠️ No changes detected</div>
                <div style={{ fontSize: "13px", color: "#4a3800" }}>
                  The modification produces no changes. Products may already have the target value, or the field is empty.
                </div>
                <div style={{ fontSize: "12px", color: "#637381", marginTop: "8px", borderTop: "1px solid #f0e4c0", paddingTop: "8px" }}>
                  Sample: {selected.slice(0, 2).map(p => `"${p.title}"`).join(", ")}
                </div>
              </div>
            </s-box>
          )}

          {/* Impact Summary (numeric only) */}
          {priceImpact && (
            <s-box padding="base">
              <div style={{ display: "flex", gap: "12px", flexWrap: "wrap" }}>
                <div style={styles.summaryCard("#2c6ecb")}>
                  <div style={{ fontSize: "28px", fontWeight: 700 }}>{changes.length}</div>
                  <div style={{ fontSize: "12px", color: "#637381", marginTop: "4px" }}>Total Changes</div>
                </div>
                <div style={styles.summaryCard("#2c6ecb")}>
                  <div style={{ fontSize: "28px", fontWeight: 700 }}>{changedProductCount}</div>
                  <div style={{ fontSize: "12px", color: "#637381", marginTop: "4px" }}>Products Affected</div>
                </div>
                <div style={styles.summaryCard("#2c6ecb")}>
                  <div style={{ fontSize: "28px", fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "100%" }} title={priceImpact.netChange}>
                    {String(priceImpact.netChange).charAt(0) !== "-" && parseFloat(priceImpact.netChange) > 0 ? "+" : ""}{priceImpact.hasPriceFields ? "$" : ""}{priceImpact.netChange}
                  </div>
                  <div style={{ fontSize: "12px", color: "#637381", marginTop: "4px" }}>Net Change ({priceImpact.pctChange}%)</div>
                </div>
              </div>
            </s-box>
          )}

          {/* Modifications applied */}
          <s-box padding="base">
            <div style={{ fontWeight: 600, fontSize: "14px", marginBottom: "8px" }}>Modifications to apply</div>
            {modifications.map((mod, idx) => {
              const fd = getFieldDef(mod.field, allFields);
              return (
                <div key={mod.id} style={{ padding: "10px 14px", marginBottom: "6px", borderRadius: "8px", backgroundColor: "#f6f6f7", fontSize: "14px" }}>
                  <strong>{idx + 1}.</strong> {fd?.icon} {fd?.label} → {getChangeTypes(mod.field, allFields).find(ct => ct.value === mod.type)?.label}: <strong>{isSizePricing(mod) ? sizeGroups(sizeCatalog,mod.sizeOptionKey)
                    .filter(g => Object.hasOwn(mod.sizePrices ?? {}, g.key) && String(mod.sizePrices[g.key]).trim() !== "")
                    .map(g => `${g.label}: $${mod.sizePrices[g.key]}`).join(" · ") : mod.value}</strong>
                  {mod.type === "find_replace" && <> → <strong>{mod.value2 || "(empty)"}</strong></>}
                  {mod.rounding && mod.rounding !== "none" && <span style={{ color: "#637381" }}> (round to .{mod.rounding === "whole" ? "00" : mod.rounding})</span>}
                </div>
              );
            })}
          </s-box>

          {/* Full change table */}
          <s-box padding="base">
            <div style={{ fontWeight: 600, fontSize: "14px", marginBottom: "8px" }}>All Changes ({changes.length})</div>
            <div style={{ maxHeight: "400px", overflowY: "auto", overflowX: "hidden", borderRadius: "10px", border: "1px solid #e1e3e5", maxWidth: "100%" }}>
              <div style={{ display: "flex", padding: "8px 10px", backgroundColor: "#f6f6f7", fontSize: "11px", fontWeight: 700, color: "#637381", textTransform: "uppercase", letterSpacing: "0.5px", position: "sticky", top: 0, zIndex: 1 }}>
                <div style={{ flex: 2, minWidth: 0 }}>Product / Variant</div>
                <div style={{ flex: 0.5, textAlign: "center", minWidth: 0 }}>Field</div>
                <div style={{ flex: 2, textAlign: "right", minWidth: 0 }}>Update</div>
              </div>
              {changes.length === 0 ? (
                <div style={{ padding: "24px", textAlign: "center", color: "#637381", fontSize: "14px" }}>
                  <div style={{ fontSize: "24px", marginBottom: "8px" }}>⚠️</div>
                  <div style={{ fontWeight: 600 }}>No changes detected</div>
                  <div style={{ fontSize: "13px" }}>Your selected products are listed above. There are no updates to apply.</div>
                </div>
              ) : (
                changes.map((c, i) => (
                  <div key={i} style={{ display: "flex", alignItems: "center", padding: "8px 10px", borderBottom: "1px solid #f1f2f3", fontSize: "12px", backgroundColor: "white", gap: "4px" }}>
                    <div style={{ flex: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>
                      <span style={{ fontWeight: 600 }}>{c.productTitle}</span>
                      {c.variantTitle && c.variantTitle !== "Default Title" && (
                        <span style={{ color: "#637381" }}> — {c.variantTitle}</span>
                      )}
                    </div>
                    <div style={{ flex: "0 0 auto", textAlign: "center", minWidth: 0 }}>
                      <span style={styles.badge("default")}>{getFieldDef(c.field)?.label || c.field}</span>
                    </div>
                    <div style={{ flex: 2, textAlign: "right", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "40%" }}>
                      <span style={{ textDecoration: "line-through", color: "#8c9196", wordBreak: "break-all" }}>{formatValue(c.field, c.oldValue, c.oldUnit)}</span>
                      <span style={{ color: "#8c9196", margin: "0 4px" }}>→</span>
                      <span style={{ fontWeight: 700, color: "#202223", wordBreak: "break-all" }}>{formatValue(c.field, c.newValue, c.newUnit)}</span>
                    </div>
                  </div>
                ))
              )}
            </div>
          </s-box>

          {executionProgress && (
            <s-box padding="base">
              <div role="status" aria-live="polite" style={{ ...styles.card, backgroundColor: "#f0f7ff" }}>
                <strong>Waiting for bulk edit results</strong>
                <p>Submitted {changes.length} changes across {executionProgress.total} products. This is not confirmation that prices were saved.</p>
                <p>Keep this tab open until the results appear. You can work in another tab.</p>
              </div>
            </s-box>
          )}

          {/* Warning — hidden during execution */}
          {changes.length > 0 && !executionProgress && (
            <s-box padding="base">
              <div style={{ padding: "14px 16px", backgroundColor: "#fef8e8", border: "1px solid #f5d680", borderRadius: "10px" }}>
                <div style={{ fontWeight: 700, color: "#916a00", marginBottom: "4px" }}>Before you execute</div>
                <div style={{ fontSize: "13px", color: "#4a3800" }}>
                  This will update <strong>{changes.length}</strong> field{changes.length !== 1 ? "s" : ""} across <strong>{changedProductCount}</strong> product{changedProductCount !== 1 ? "s" : ""}. Changes take effect immediately. You can undo from the results page.
                </div>
              </div>
            </s-box>
          )}

          {/* Navigation */}
          <div style={{ padding: "12px 16px", marginBottom: "100px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
              <button style={{ ...styles.secondaryBtn, whiteSpace: "nowrap" }} onClick={() => setStep(2)} disabled={!!executionProgress}>← Back to Configure</button>
              <button
                style={{ ...styles.primaryBtn(changes.length > 0 && !executionProgress), backgroundColor: changes.length > 0 && !executionProgress ? "#008060" : "#c4cdd5" }}
                onClick={handleExecute}
                disabled={changes.length === 0 || !!executionProgress || !!priceAudit?.blocked}
              >
                {executionProgress ? "Waiting for results…" : `Apply ${changes.length} Change${changes.length !== 1 ? "s" : ""}`}
              </button>
            </div>
          </div>

          {/* Confirm dialog */}
          {showConfirmDialog && (
            <div style={{ position: "fixed", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 9999 }}>
              <div style={{ backgroundColor: "white", borderRadius: "16px", padding: "24px", maxWidth: "420px", width: "90%", boxShadow: "0 20px 60px rgba(0,0,0,0.3)" }}>
                <div style={{ fontSize: "18px", fontWeight: 700, marginBottom: "8px" }}>Confirm Bulk Update</div>
                <div style={{ fontSize: "14px", color: "#637381", marginBottom: "20px" }}>
                  You are about to update <strong>{changes.length}</strong> field{changes.length !== 1 ? "s" : ""} across <strong>{changedProductCount}</strong> product{changedProductCount !== 1 ? "s" : ""}. This takes effect immediately.
                  <p style={{ margin: "8px 0 0" }}>Keep this tab open until the results appear. You can work in another tab.</p>
                </div>
                <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end" }}>
                  <button style={styles.secondaryBtn} onClick={() => setShowConfirmDialog(false)}>Cancel</button>
                  <button style={{ ...styles.primaryBtn(true), backgroundColor: "#008060" }} onClick={confirmExecute}>Yes, Apply Changes</button>
                </div>
              </div>
            </div>
          )}
        </s-section>
      )}

      {/* ════════════════════ STEP 4: RESULTS ════════════════════ */}
      {step === 4 && executionResult && (
        <s-section>
          <s-box padding="base">
            <div style={{ textAlign: "center", padding: "20px 16px" }}>
              {networkError || executionResult.networkError ? (
                <>
                  <div style={{ fontSize: "40px", marginBottom: "12px", lineHeight: 1 }}>⚠️</div>
                  <s-text variant="headingLg" fontWeight="bold">{executionResult.status === "not_started" ? "Edit did not start" : "Connection Interrupted"}</s-text>
                  <div style={{ fontSize: "14px", color: "#637381", marginTop: "8px", maxWidth: "480px", margin: "8px auto 0" }}>
                    {networkError || "The connection was lost during execution. Some changes may have been applied."}
                  </div>
                </>
              ) : (
                <>
                  <div style={{ fontSize: "40px", marginBottom: "12px", lineHeight: 1 }}>{executionResult.errorCount === 0 && !executionResult.historyWarning && executionResult.successCount > 0 ? "✅" : "⚠️"}</div>
                  <s-text variant="headingLg" fontWeight="bold">
                    {executionResult.historyWarning ? "Check the edit history record" : executionResult.status === "needs_verification" ? "Some changes could not be verified" : !executionResult.successCount ? "No changes confirmed" : executionResult.errorCount > 0 ? "Some changes need your attention" : "All Changes Applied Successfully"}
                  </s-text>
                </>
              )}
            </div>
          </s-box>

          {/* Network error guidance */}
          {(networkError || executionResult.networkError) && executionResult.status !== "not_started" && (
            <s-box padding="base">
              <div style={{ padding: "16px", backgroundColor: "#fef8e8", border: "1px solid #f5d680", borderRadius: "10px" }}>
                <div style={{ fontWeight: 700, color: "#916a00", marginBottom: "8px" }}>What happened?</div>
                <div style={{ fontSize: "13px", color: "#4a3800", lineHeight: "1.6" }}>
                  The app did not receive a final result. Do not repeat the edit until you check what was saved.
                </div>
                <div style={{ fontWeight: 700, color: "#916a00", marginTop: "12px", marginBottom: "6px" }}>What should you do?</div>
                <div style={{ fontSize: "13px", color: "#4a3800", lineHeight: "1.6" }}>
                  1. Go to <strong>History</strong> to see which changes were saved.<br />
                  2. Check your <strong>Products</strong> in Shopify to verify current prices.<br />
                  3. If some changes are missing, you can re-run the bulk edit for the remaining products.
                </div>
              </div>
            </s-box>
          )}

          {/* Normal success/error summary (only show when NOT a network error) */}
          {!networkError && !executionResult.networkError && (
            <s-box padding="base">
              <div style={{ display: "flex", gap: "16px", flexWrap: "wrap", justifyContent: "center" }}>
                <div style={styles.summaryCard("#2c6ecb")}>
                  <div style={{ fontSize: "32px", fontWeight: 700 }}>{executionResult.successCount}</div>
                  <div style={{ fontSize: "13px", color: "#637381", marginTop: "4px" }}>Changes Applied</div>
                </div>
                {executionResult.errorCount > 0 && (
                  <div style={styles.summaryCard("#d72c0d")}>
                    <div style={{ fontSize: "32px", fontWeight: 700, color: "#d72c0d" }}>{executionResult.errorCount}</div>
                    <div style={{ fontSize: "13px", color: "#637381", marginTop: "4px" }}>Errors</div>
                  </div>
                )}
                <div style={styles.summaryCard("#2c6ecb")}>
                  <div style={{ fontSize: "32px", fontWeight: 700 }}>{executionResult.totalProducts}</div>
                  <div style={{ fontSize: "13px", color: "#637381", marginTop: "4px" }}>Products in the submitted edit</div>
                </div>
              </div>
            </s-box>
          )}

          {(executionResult.unknownCount > 0 || executionResult.skippedCount > 0) && (
            <s-box padding="base">
              {executionResult.unknownCount > 0 && <p>{executionResult.unknownCount} changes have an unconfirmed outcome. Check Shopify before retrying.</p>}
              {executionResult.skippedCount > 0 && <p>{executionResult.skippedCount} changes were not attempted.</p>}
            </s-box>
          )}
          {(executionResult.runId || executionResult.historyWarning) && (
            <s-box padding="base">
              {executionResult.runId && <p>History reference: <code>{executionResult.runId}</code></p>}
              {executionResult.historyWarning && <p role="alert">{executionResult.historyWarning}</p>}
            </s-box>
          )}

          {executionResult.errors?.length > 0 && (
            <s-box padding="base">
              <div style={{ ...styles.card, borderLeft: "3px solid #d72c0d" }}>
                <div style={{ fontWeight: 600, fontSize: "14px", color: "#d72c0d", marginBottom: "8px" }}>Errors</div>
                {executionResult.errors.map((err, i) => (
                  <div key={i} style={{ padding: "6px 0", borderBottom: i < executionResult.errors.length - 1 ? "1px solid #f1f2f3" : "none", fontSize: "13px" }}>
                    <strong>{err.product}</strong>: {err.errors.join(", ")}
                  </div>
                ))}
              </div>
            </s-box>
          )}

          <s-box padding="base">
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", justifyContent: "center" }}>
              {lastChanges?.length > 0 && !networkError && !executionResult.networkError && !executionResult.historyWarning && !["processing", "needs_verification", "history_error"].includes(executionResult.status) && (
                <button style={styles.dangerBtn(true)} onClick={handleRevert} disabled={isExecuting}>
                  {isExecuting ? "Reverting..." : "↩ Undo All Changes"}
                </button>
              )}
              <button style={styles.primaryBtn(true)} onClick={() => {
                navigate("/app/bulk-edit");
              }}>Start New Bulk Edit</button>
              <button style={{ ...styles.secondaryBtn, fontWeight: 700 }} onClick={() => navigate("/app/history")}>View History</button>
              <button style={styles.secondaryBtn} onClick={() => navigate("/app")}>Back to Dashboard</button>
            </div>
          </s-box>
        </s-section>
      )}
    </s-page>
  );
}

export function ErrorBoundary() {
  const error = useRouteError();
  const navigate = useNavigate();
  const isResponse = isRouteErrorResponse(error);

  const title = isResponse
    ? `${error.status} — ${error.statusText || "Something went wrong"}`
    : "Something Went Wrong";

  const message = isResponse
    ? "The server returned an unexpected response. This may be caused by a temporary network issue."
    : (error?.message || "An unexpected error occurred. This is often caused by a network interruption.");

  return (
    <s-page>
      <s-section>
        <s-box padding="base">
          <div style={{ textAlign: "center", padding: "40px 20px" }}>
            <div style={{ fontSize: "48px", marginBottom: "12px" }}>⚠️</div>
            <div style={{ fontSize: "20px", fontWeight: 700, color: "#202223", marginBottom: "8px" }}>{title}</div>
            <div style={{ fontSize: "14px", color: "#637381", maxWidth: "480px", margin: "0 auto 24px", lineHeight: "1.6" }}>
              {message}
            </div>
            <div style={{ padding: "16px", backgroundColor: "#fef8e8", border: "1px solid #f5d680", borderRadius: "10px", maxWidth: "480px", margin: "0 auto 24px", textAlign: "left" }}>
              <div style={{ fontWeight: 700, color: "#916a00", marginBottom: "6px" }}>If you were executing a bulk edit:</div>
              <div style={{ fontSize: "13px", color: "#4a3800", lineHeight: "1.6" }}>
                Some changes may have been applied before the error occurred. Please check the <strong>History</strong> page and your <strong>Products</strong> in Shopify to verify what was saved.
              </div>
            </div>
            <div style={{ display: "flex", gap: "8px", justifyContent: "center", flexWrap: "wrap" }}>
              <button
                onClick={() => window.location.reload()}
                style={{ padding: "10px 20px", backgroundColor: "#2c6ecb", color: "white", border: "none", borderRadius: "8px", fontSize: "14px", fontWeight: 600, cursor: "pointer" }}
              >
                Reload Page
              </button>
              <button
                onClick={() => navigate("/app/history")}
                style={{ padding: "10px 20px", backgroundColor: "white", color: "#202223", border: "1px solid #c9cccf", borderRadius: "8px", fontSize: "14px", fontWeight: 700, cursor: "pointer" }}
              >
                View History
              </button>
              <button
                onClick={() => navigate("/app")}
                style={{ padding: "10px 20px", backgroundColor: "white", color: "#202223", border: "1px solid #c9cccf", borderRadius: "8px", fontSize: "14px", fontWeight: 600, cursor: "pointer" }}
              >
                Back to Dashboard
              </button>
            </div>
          </div>
        </s-box>
      </s-section>
    </s-page>
  );
}

export const headers = (headersArgs) => {
  const headers = new Headers(boundary.headers(headersArgs));
  headers.set("Cache-Control", "no-store, private, max-age=0");
  return headers;
};
