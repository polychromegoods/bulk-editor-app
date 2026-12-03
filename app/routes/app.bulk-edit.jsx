import { useState, useEffect, useCallback, useMemo } from "react";
import { useLoaderData, useFetcher, useNavigate, useRouteError, isRouteErrorResponse, useRevalidator, useLocation } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { VARIANT_TITLE_FIELD, parseVariantTitle, titleFromOptions, variantUpdateErrors } from "../lib/variant-title";
import { prepareVariantTitleChanges, verifyVariantTitleChanges } from "../lib/variant-title.server";
import { INVENTORY_EDIT_FIELDS, VARIANT_INVENTORY_FIELDS, WEIGHT_UNIT_LABELS } from "../lib/variant-inventory";
import { prepareVariantInventoryChanges, mergeVariantInventoryInput, verifyVariantInventoryChanges } from "../lib/variant-inventory.server";

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const url = new URL(request.url);
  const cursor = url.searchParams.get("cursor") || null;
  const loadAll = url.searchParams.get("loadAll") === "true";
  const PAGE_SIZE = loadAll ? 250 : 50;

  // Product query WITH weight (requires read_inventory scope)
  const PRODUCTS_QUERY_WITH_WEIGHT = `#graphql
    query ($first: Int!, $after: String, $includeCosts: Boolean!) {
      products(first: $first, after: $after) {
        pageInfo { hasNextPage endCursor }
        edges {
          node {
            id title handle status productType vendor tags
            featuredMedia { preview { image { url altText } } }
            metafields(first: 50) {
              edges {
                node { namespace key value type }
              }
            }
            variants(first: 100) {
              edges {
                node {
                  id title price compareAtPrice sku barcode inventoryQuantity
                  selectedOptions { name value }
                  inventoryItem { id tracked unitCost @include(if: $includeCosts) { amount currencyCode } measurement { weight { value unit } } }
                }
              }
            }
          }
        }
      }
    }`;

  // Fallback query WITHOUT weight (if read_inventory scope not granted)
  const PRODUCTS_QUERY_NO_WEIGHT = `#graphql
    query ($first: Int!, $after: String, $includeCosts: Boolean!) {
      products(first: $first, after: $after) {
        pageInfo { hasNextPage endCursor }
        edges {
          node {
            id title handle status productType vendor tags
            featuredMedia { preview { image { url altText } } }
            metafields(first: 50) {
              edges {
                node { namespace key value type }
              }
            }
            variants(first: 100) {
              edges {
                node {
                  id title price compareAtPrice sku barcode inventoryQuantity
                  selectedOptions { name value }
                  inventoryItem { id tracked unitCost @include(if: $includeCosts) { amount currencyCode } }
                }
              }
            }
          }
        }
      }
    }`;

  // Load products — either first page or all (for loadAll mode)
  let allProducts = [];
  let hasNextPage = true;
  let endCursor = cursor;
  let useWeightQuery = true;
  let includeCosts = true;
  let pagesLoaded = 0;
  const maxPages = loadAll ? 100 : 1; // 1 page for initial load, all for loadAll

  while (hasNextPage && pagesLoaded < maxPages) {
    try {
      const response = await admin.graphql(
        useWeightQuery ? PRODUCTS_QUERY_WITH_WEIGHT : PRODUCTS_QUERY_NO_WEIGHT,
        { variables: { first: PAGE_SIZE, after: endCursor, includeCosts } }
      );
      const data = await response.json();
      if (data.errors?.length && includeCosts) { includeCosts = false; continue; }
      if (data.errors && data.errors.length > 0 && useWeightQuery) {
        console.warn("Weight query failed, falling back to no-weight query:", data.errors[0]?.message);
        useWeightQuery = false;
        continue;
      }
      const edges = data.data?.products?.edges || [];
      allProducts = allProducts.concat(edges.map((e) => e.node));
      hasNextPage = data.data?.products?.pageInfo?.hasNextPage || false;
      endCursor = data.data?.products?.pageInfo?.endCursor || null;
      pagesLoaded++;
    } catch (err) {
      if (includeCosts) { includeCosts = false; continue; }
      if (useWeightQuery) {
        console.warn("Weight query threw error, falling back to no-weight query:", err.message);
        useWeightQuery = false;
        continue;
      }
      throw err;
    }
  }
  const products = allProducts;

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
          productTags(first: 250, after: $after) {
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

  const recentEdits = await prisma.bulkEdit.findMany({
    where: { shop: session.shop },
    orderBy: { createdAt: "desc" },
    take: 5,
  });

  // Get total product count
  const countResponse = await admin.graphql(`#graphql
    query { productsCount { count } }
  `);
  const countData = await countResponse.json();
  const totalProductCount = countData.data?.productsCount?.count || products.length;

  let shopPlan = await prisma.shopPlan.findUnique({ where: { shop: session.shop } });
  if (!shopPlan) {
    shopPlan = await prisma.shopPlan.create({ data: { shop: session.shop } });
  }

  const now = new Date();
  const resetDate = new Date(shopPlan.monthlyEditReset);
  if (now.getMonth() !== resetDate.getMonth() || now.getFullYear() !== resetDate.getFullYear()) {
    shopPlan = await prisma.shopPlan.update({
      where: { shop: session.shop },
      data: { monthlyEdits: 0, monthlyEditReset: now },
    });
  }

  // New tier limits: free = 15 products per edit, paid = unlimited
  const PRODUCTS_PER_EDIT = { free: 15, unlimited: Infinity, pro: Infinity, premium: Infinity };
  const plan = shopPlan.plan || "free";
  const productsPerEdit = PRODUCTS_PER_EDIT[plan] || 15;
  const monthlyEdits = shopPlan.monthlyEdits || 0;

  return {
    products, vendors, productTypes, allTags, collections,
    shop: session.shop, recentEdits, metafieldDefinitions,
    currentPlan: plan, monthlyEdits, productsPerEdit,
    hasNextPage, endCursor, totalProductCount,
  };
};

// Prevent automatic loader revalidation after fetcher actions.
// When the network drops AFTER the action succeeds but BEFORE the revalidation GET,
// React Router throws an unrecoverable error that App Bridge catches as "Application Error".
// By skipping revalidation on fetcher submissions, we keep the component alive so our
// own error handling (networkError state, ErrorBoundary) can display a user-friendly message.
export function shouldRevalidate({ formMethod, defaultShouldRevalidate }) {
  // Only skip revalidation for POST/PUT/DELETE (action submissions)
  // Allow normal GET navigations to revalidate as usual
  if (formMethod && formMethod !== "GET") {
    return false;
  }
  return defaultShouldRevalidate;
}

export const action = async ({ request }) => {
  let admin, session;
  try {
    ({ admin, session } = await authenticate.admin(request));
  } catch (authErr) {
    console.error("[BulkEdit] Authentication failed:", authErr.message);
    return { success: false, networkError: true, message: "Authentication failed. Please reload the page and try again." };
  }
  const formData = await request.formData();
  const intent = formData.get("intent");

  if (intent === "execute") {
    let shopPlan = await prisma.shopPlan.findUnique({ where: { shop: session.shop } });
    if (!shopPlan) {
      shopPlan = await prisma.shopPlan.create({ data: { shop: session.shop } });
    }
    // New tier limits: free = 15 products per edit, paid = unlimited
    const PRODUCTS_PER_EDIT = { free: 15, unlimited: Infinity, pro: Infinity, premium: Infinity };
    const plan = shopPlan.plan || "free";
    const productsPerEdit = PRODUCTS_PER_EDIT[plan] || 15;

    // Check product count limit for free tier
    const changesPreCheck = JSON.parse(formData.get("changes") || "[]");
    const uniqueProducts = new Set(changesPreCheck.map(c => c.productId));
    if (productsPerEdit !== Infinity && uniqueProducts.size > productsPerEdit) {
      return { success: false, limitReached: true, currentPlan: plan, productsPerEdit, productsAttempted: uniqueProducts.size };
    }

    const changesRaw = formData.get("changes");
    const editName = formData.get("editName") || "Bulk Edit";
    const changes = JSON.parse(changesRaw);

    let successCount = 0;
    let errorCount = 0;
    const errors = [];
    const historyRecords = [];

    // Group changes by product
    const changesByProduct = {};
    for (const change of changes) {
      if (!changesByProduct[change.productId]) {
        changesByProduct[change.productId] = [];
      }
      changesByProduct[change.productId].push(change);
    }

    for (const [productId, productChanges] of Object.entries(changesByProduct)) {
      try {
        // Separate product-level, variant-level, and metafield changes
        const metafieldChanges = productChanges.filter(c => c.field.startsWith("metafield::"));
        const productLevelChanges = productChanges.filter(c => ["title", "handle", "vendor", "productType", "status", "tags", "templateSuffix"].includes(c.field));
        const inventoryQuantityChanges = productChanges.filter(c => c.field === "inventoryQuantity");
        const variantLevelChanges = productChanges.filter(c => ["variantTitle", "price", "compareAtPrice", "sku", "barcode", "weight", "weightUnit", "cost", "taxable", "tracked"].includes(c.field));
        // Validate title edits against fresh options and ALL siblings before any
        // write for this product. Never rename unselected variants or option names.
        const titlePlans = await prepareVariantTitleChanges(admin, productId,
          variantLevelChanges.filter(change => change.field === "variantTitle"));
        const inventoryPlans = await prepareVariantInventoryChanges(admin, productId,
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

          const mfResult = await admin.graphql(metafieldMutation, {
            variables: { metafields },
          });
          const mfResultData = await mfResult.json();
          const mfUserErrors = mfResultData.data?.metafieldsSet?.userErrors || [];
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

          const result = await admin.graphql(productMutation, {
            variables: { input: { id: productId, ...productInput } },
          });
          const resultData = await result.json();
          const userErrors = resultData.data?.productUpdate?.userErrors || [];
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
                console.error("URL redirect creation failed:", redirectErr.message);
              }
            }
          }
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

          const result = await admin.graphql(mutation, {
            variables: { productId, variants },
          });
          const resultData = await result.json();
          const userErrors = variantUpdateErrors(resultData);
          let verificationError = null;
          if (userErrors.length === 0 && (titlePlans.size > 0 || inventoryPlans.size > 0)) {
            try {
              await verifyVariantTitleChanges(admin, titlePlans);
              await verifyVariantInventoryChanges(admin, inventoryPlans);
            } catch (error) {
              verificationError = error;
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
                  continue;
                }

                const setQtyMutation = `#graphql
                  mutation inventorySetQuantities($input: InventorySetQuantitiesInput!) {
                    inventorySetQuantities(input: $input) {
                      inventoryAdjustmentGroup { createdAt reason }
                      userErrors { field message }
                    }
                  }`;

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
                const setErrors = setResultData.data?.inventorySetQuantities?.userErrors || [];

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
              } catch (invErr) {
                errorCount++;
                errors.push({ product: change.productTitle, errors: [invErr.message || "Inventory update failed"] });
              }
            }
          }
        }
      } catch (err) {
        errorCount += productChanges.length;
        errors.push({ product: productChanges[0]?.productTitle, errors: [err.message || "Unknown error"] });
        // Record failed changes in history for network/exception errors
        for (const change of productChanges) {
          historyRecords.push({
            shop: session.shop,
            productId: change.productId,
            variantId: change.variantId || change.productId,
            productTitle: change.productTitle,
            variantTitle: change.variantTitle || null,
            oldPrice: change.oldValue,
            newPrice: err.message || "Unknown error",
            changeType: change.field,
            changeSource: "bulk_edit_failed",
          });
        }
      }
    }

    // Save results to database — wrapped in try/catch so partial Shopify API
    // successes are still recorded even if the DB write or network drops
    try {
      const bulkEditRecord = await prisma.bulkEdit.create({
        data: {
          shop: session.shop,
          name: editName,
          status: errorCount === 0 ? "completed" : "partial",
          productCount: Object.keys(changesByProduct).length,
          changes: JSON.stringify(changes.slice(0, 50)),
        },
      });

      const enrichedHistoryRecords = historyRecords.map(record => ({
        ...record,
        bulkEditId: bulkEditRecord.id,
        bulkEditName: editName,
      }));

      if (enrichedHistoryRecords.length > 0) {
        await prisma.priceHistory.createMany({ data: enrichedHistoryRecords });
      }

      await prisma.shopPlan.update({
        where: { shop: session.shop },
        data: { monthlyEdits: { increment: 1 } },
      });
    } catch (dbErr) {
      console.error("[BulkEdit] Database save error (changes may have been applied to Shopify):", dbErr.message);
      errors.push({ product: "Database", errors: ["Some changes were applied to Shopify but could not be saved to history. Check your products to verify."] });
    }

    const undoChanges = historyRecords.filter(record => ["bulk_edit", "bulk_edit_unverified"].includes(record.changeSource)).map(record => ({
      productId: record.productId, productTitle: record.productTitle,
      variantId: record.variantId, variantTitle: record.variantTitle,
      field: record.changeType, oldValue: record.oldPrice, newValue: record.newPrice,
    }));
    return { success: true, successCount, errorCount, errors, undoChanges, totalProducts: Object.keys(changesByProduct).length, partialWarning: errorCount > 0 };
  }

  if (intent === "search_products") {
    // Server-side product search using Shopify's query parameter
    const searchQuery = formData.get("query") || "";
    const SEARCH_QUERY_WITH_WEIGHT = `#graphql
      query ($first: Int!, $after: String, $query: String, $includeCosts: Boolean!) {
        products(first: $first, after: $after, query: $query) {
          pageInfo { hasNextPage endCursor }
          edges {
            node {
              id title handle status productType vendor tags
              featuredMedia { preview { image { url altText } } }
              metafields(first: 50) {
                edges {
                  node { namespace key value type }
                }
              }
              variants(first: 100) {
                edges {
                  node {
                    id title price compareAtPrice sku barcode inventoryQuantity
                    selectedOptions { name value }
                    inventoryItem { id tracked unitCost @include(if: $includeCosts) { amount currencyCode } measurement { weight { value unit } } }
                  }
                }
              }
            }
          }
        }
      }`;
    const SEARCH_QUERY_NO_WEIGHT = `#graphql
      query ($first: Int!, $after: String, $query: String, $includeCosts: Boolean!) {
        products(first: $first, after: $after, query: $query) {
          pageInfo { hasNextPage endCursor }
          edges {
            node {
              id title handle status productType vendor tags
              featuredMedia { preview { image { url altText } } }
              metafields(first: 50) {
                edges {
                  node { namespace key value type }
                }
              }
              variants(first: 100) {
                edges {
                  node {
                    id title price compareAtPrice sku barcode inventoryQuantity
                    selectedOptions { name value }
                    inventoryItem { id tracked unitCost @include(if: $includeCosts) { amount currencyCode } }
                  }
                }
              }
            }
          }
        }
      }`;

    let searchProducts = [];
    let hasNextPage = true;
    let endCursor = null;
    let useWeight = true;
    let includeCosts = true;
    let pages = 0;
    const maxPages = 10; // up to 2500 products

    while (hasNextPage && pages < maxPages) {
      try {
        const resp = await admin.graphql(
          useWeight ? SEARCH_QUERY_WITH_WEIGHT : SEARCH_QUERY_NO_WEIGHT,
          { variables: { first: 250, after: endCursor, query: searchQuery || null, includeCosts } }
        );
        const d = await resp.json();
        if (d.errors?.length && includeCosts) { includeCosts = false; continue; }
        if (d.errors && d.errors.length > 0 && useWeight) {
          useWeight = false;
          continue;
        }
        const edges = d.data?.products?.edges || [];
        searchProducts = searchProducts.concat(edges.map(e => e.node));
        hasNextPage = d.data?.products?.pageInfo?.hasNextPage || false;
        endCursor = d.data?.products?.pageInfo?.endCursor || null;
        pages++;
      } catch (err) {
        if (includeCosts) { includeCosts = false; continue; }
        if (useWeight) { useWeight = false; continue; }
        console.error("[BulkEdit] Search error:", err.message);
        break;
      }
    }

    return { success: true, intent: "search_products", products: searchProducts, totalFound: searchProducts.length };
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

function evaluateFilter(product, rule) {
  let value;
  // Handle metafield filters
  if (rule.field.startsWith("metafield::")) {
    const parts = rule.field.split("::");
    const namespace = parts[1];
    const key = parts[2];
    const mfEdges = product.metafields?.edges || [];
    const mf = mfEdges.find(e => e.node.namespace === namespace && e.node.key === key);
    value = mf?.node?.value || "";
  } else {
    switch (rule.field) {
      case "price":
        value = product.variants?.edges?.[0]?.node?.price || "";
        break;
      case "compareAtPrice":
        value = product.variants?.edges?.[0]?.node?.compareAtPrice || "";
        break;
      case "inventoryQuantity":
        value = String(product.variants?.edges?.[0]?.node?.inventoryQuantity ?? "");
        break;
      case "sku":
        value = product.variants?.edges?.[0]?.node?.sku || "";
        break;
      case "weight":
        value = String(product.variants?.edges?.[0]?.node?.inventoryItem?.measurement?.weight?.value ?? "0");
        break;
      case "tracked":
        value = product.variants?.edges?.[0]?.node?.inventoryItem?.tracked ? "true" : "false";
        break;
      case "templateSuffix":
        value = product.templateSuffix || "";
        break;
      case "variantTitle": {
        // Check each variant title individually (not joined) for proper matching
        const variantTitles = (product.variants?.edges || []).map(e => e.node?.title || "");
        const rvNorm = String(rule.value || "").toLowerCase().replace(/\s+/g, "");
        const rv2Norm = String(rule.value2 || "").toLowerCase().replace(/\s+/g, "");
        switch (rule.operator) {
          case "contains":
            return variantTitles.some(t => t.toLowerCase().replace(/\s+/g, "").includes(rvNorm));
          case "not_contains":
            return !variantTitles.some(t => t.toLowerCase().replace(/\s+/g, "").includes(rvNorm));
          case "equals":
            return variantTitles.some(t => t.toLowerCase().replace(/\s+/g, "") === rvNorm);
          case "not_equals":
            return !variantTitles.some(t => t.toLowerCase().replace(/\s+/g, "") === rvNorm);
          case "starts_with":
            return variantTitles.some(t => t.toLowerCase().replace(/\s+/g, "").startsWith(rvNorm));
          case "ends_with":
            return variantTitles.some(t => t.toLowerCase().replace(/\s+/g, "").endsWith(rvNorm));
          case "is_empty":
            return variantTitles.every(t => !t || t === "Default Title");
          case "is_not_empty":
            return variantTitles.some(t => t && t !== "Default Title");
          default:
            return true;
        }
      }
      case "tags":
        value = (product.tags || []).join(", ");
        break;
      default:
        value = product[rule.field] || "";
    }
  }

  const v = String(value).toLowerCase();
  const rv = String(rule.value || "").toLowerCase();
  const rv2 = String(rule.value2 || "").toLowerCase();

  switch (rule.operator) {
    case "contains": return v.includes(rv);
    case "not_contains": return !v.includes(rv);
    case "equals": return rule.field === "price" || rule.field === "compareAtPrice" || rule.field === "inventoryQuantity"
      ? parseFloat(value) === parseFloat(rule.value) : v === rv;
    case "not_equals": return rule.field === "price" || rule.field === "compareAtPrice" || rule.field === "inventoryQuantity"
      ? parseFloat(value) !== parseFloat(rule.value) : v !== rv;
    case "starts_with": return v.startsWith(rv);
    case "ends_with": return v.endsWith(rv);
    case "is_empty": return !value || value === "";
    case "is_not_empty": return value && value !== "";
    case "greater_than": return parseFloat(value) > parseFloat(rule.value);
    case "less_than": return parseFloat(value) < parseFloat(rule.value);
    case "greater_or_equal": return parseFloat(value) >= parseFloat(rule.value);
    case "less_or_equal": return parseFloat(value) <= parseFloat(rule.value);
    case "between": return parseFloat(value) >= parseFloat(rule.value) && parseFloat(value) <= parseFloat(rv2);
    default: return true;
  }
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
  const fetcher = useFetcher();
  const loadMoreFetcher = useFetcher();
  const navigate = useNavigate();
  const shopify = useAppBridge();
  const location = useLocation();

  const { vendors, productTypes, allTags, collections, shop, recentEdits, currentPlan, monthlyEdits, productsPerEdit, totalProductCount, metafieldDefinitions } = loaderData;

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

  // Reset to step 1 when navigating to this route from sidebar (location key changes)
  useEffect(() => {
    setStep(1);
  }, [location.key]);

  // Step 1 state
  const [filterRules, setFilterRules] = useState([{ id: 1, field: "title", operator: "contains", value: "", value2: "" }]);
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [excludedVariantIds, setExcludedVariantIds] = useState(new Set()); // variants to skip when variant filter is active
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
  const [executionProgress, setExecutionProgress] = useState(null); // { completed, total, currentProduct, errors }

  // Load all remaining products
  const loadAllProducts = () => {
    if (!hasMore || isLoadingMore) return;
    setIsLoadingMore(true);
    loadMoreFetcher.load(`/app/bulk-edit?loadAll=true&cursor=${nextCursor || ""}`);
  };

  // Handle load more response
  useEffect(() => {
    if (loadMoreFetcher.data && loadMoreFetcher.state === "idle") {
      const newProducts = loadMoreFetcher.data.products || [];
      setAllProducts(prev => {
        const existingIds = new Set(prev.map(p => p.id));
        const unique = newProducts.filter(p => !existingIds.has(p.id));
        return [...prev, ...unique];
      });
      setHasMore(loadMoreFetcher.data.hasNextPage || false);
      setNextCursor(loadMoreFetcher.data.endCursor || null);
      setIsLoadingMore(false);
    }
  }, [loadMoreFetcher.data, loadMoreFetcher.state]);

  // Handle server-side search response
  useEffect(() => {
    if (searchFetcher.state === "idle" && searchFetcher.data) {
      // Clear searching state whenever fetcher returns to idle with data
      if (searchFetcher.data.intent === "search_products") {
        setServerFilteredProducts(searchFetcher.data.products || []);
      }
      setIsSearching(false);
    }
  }, [searchFetcher.data, searchFetcher.state]);

  // Safety timeout: if searching takes more than 15 seconds, stop the spinner
  useEffect(() => {
    if (!isSearching) return;
    const timeout = setTimeout(() => {
      setIsSearching(false);
    }, 15000);
    return () => clearTimeout(timeout);
  }, [isSearching]);

  // Build Shopify query string from filter rules and trigger server-side search
  const buildShopifyQuery = useCallback((rules) => {
    const parts = [];
    for (const rule of rules) {
      if (!rule.value && !["is_empty", "is_not_empty"].includes(rule.operator)) continue;
      const val = rule.value || "";
      switch (rule.field) {
        case "tags":
          if (rule.operator === "contains" || rule.operator === "equals") parts.push(`tag:${val}`);
          else if (rule.operator === "not_contains" || rule.operator === "not_equals") parts.push(`-tag:${val}`);
          break;
        case "title":
          if (rule.operator === "equals") parts.push(`title:"${val}"`);
          else if (rule.operator === "contains") parts.push(`title:*${val}*`);
          else if (rule.operator === "not_contains") parts.push(`-title:*${val}*`);
          break;
        case "vendor":
          if (rule.operator === "equals") parts.push(`vendor:"${val}"`);
          else if (rule.operator === "contains") parts.push(`vendor:*${val}*`);
          else if (rule.operator === "not_equals") parts.push(`-vendor:"${val}"`);
          break;
        case "productType":
          if (rule.operator === "equals") parts.push(`product_type:"${val}"`);
          else if (rule.operator === "contains") parts.push(`product_type:*${val}*`);
          else if (rule.operator === "not_equals") parts.push(`-product_type:"${val}"`);
          break;
        case "status":
          if (rule.operator === "equals") parts.push(`status:${val.toLowerCase()}`);
          else if (rule.operator === "not_equals") parts.push(`-status:${val.toLowerCase()}`);
          break;
        case "sku":
          if (rule.operator === "contains" || rule.operator === "equals") parts.push(`sku:${val}`);
          break;
        case "price":
          if (rule.operator === "equals") parts.push(`variants.price:${val}`);
          else if (rule.operator === "greater_than") parts.push(`variants.price:>${val}`);
          else if (rule.operator === "less_than") parts.push(`variants.price:<${val}`);
          else if (rule.operator === "greater_or_equal") parts.push(`variants.price:>=${val}`);
          else if (rule.operator === "less_or_equal") parts.push(`variants.price:<=${val}`);
          break;
        case "inventoryQuantity":
          if (rule.operator === "equals") parts.push(`inventory_total:${val}`);
          else if (rule.operator === "greater_than") parts.push(`inventory_total:>${val}`);
          else if (rule.operator === "less_than") parts.push(`inventory_total:<${val}`);
          break;
        default:
          // For fields without direct Shopify query support, fall back to client-side
          break;
      }
    }
    return parts.join(" AND ");
  }, []);

  // Trigger server-side search when filter rules change (debounced)
  useEffect(() => {
    if (filterRules.length === 0) {
      setServerFilteredProducts(null);
      setIsSearching(false);
      return;
    }
    // Only search if all rules have values (or are empty/not-empty operators)
    const allValid = filterRules.every(r => r.value || ["is_empty", "is_not_empty"].includes(r.operator));
    if (!allValid) return;

    const query = buildShopifyQuery(filterRules);
    if (query) {
      setIsSearching(true);
      const timer = setTimeout(() => {
        searchFetcher.submit(
          { intent: "search_products", query },
          { method: "POST" }
        );
      }, 500); // 500ms debounce
      return () => clearTimeout(timer);
    } else {
      // If we can't build a Shopify query (unsupported field combos), fall back to client-side
      setServerFilteredProducts(null);
      setIsSearching(false);
    }
  }, [filterRules]);

  // Update tag suggestions when typing in a tag filter
  const updateTagSuggestions = useCallback((value) => {
    if (!value) { setTagSuggestions([]); return; }
    const lower = value.toLowerCase();
    const matches = allTags.filter(t => t.toLowerCase().includes(lower)).slice(0, 10);
    setTagSuggestions(matches);
  }, [allTags]);

  // Clone support: check URL for clone parameter
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const cloneId = params.get("clone");
    if (cloneId && recentEdits) {
      const editToClone = recentEdits.find(e => e.id === cloneId);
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
  const addFilterRule = () => {
    setFilterRules((prev) => [...prev, { id: Date.now(), field: "title", operator: "contains", value: "", value2: "" }]);
  };

  const updateFilterRule = (id, key, val) => {
    setFilterRules((prev) =>
      prev.map((r) => {
        if (r.id !== id) return r;
        const updated = { ...r, [key]: val };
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

  const removeFilterRule = (id) => setFilterRules((prev) => prev.filter((r) => r.id !== id));
  const clearAllFilters = () => {
    setFilterRules([]);
    setServerFilteredProducts(null);
    setIsSearching(false);
    setTagSuggestions([]);
    setShowTagSuggestions(null);
  };

  // Filtered products — use server results when available, otherwise client-side
  const filtered = useMemo(() => {
    if (serverFilteredProducts !== null) {
      // Server-side results from Shopify, but Shopify's query can return fuzzy matches.
      // Apply ALL filter rules client-side to ensure exact matching (especially for vendor/title equals).
      return serverFilteredProducts.filter(p => {
        for (const rule of filterRules) {
          if (!evaluateFilter(p, rule)) return false;
        }
        return true;
      });
    }
    return products.filter((p) => {
      for (const rule of filterRules) {
        if (!evaluateFilter(p, rule)) return false;
      }
      return true;
    });
  }, [products, filterRules, serverFilteredProducts]);

  const selected = useMemo(() => filtered.filter((p) => selectedIds.has(p.id)), [filtered, selectedIds]);

  // Detect if a variant title filter is active
  const variantTitleFilter = useMemo(() => {
    return filterRules.find(r => r.field === "variantTitle" && r.value && !["is_empty", "is_not_empty"].includes(r.operator));
  }, [filterRules]);

  // Helper: check if a single variant matches the active variant title filter
  const variantMatchesFilter = useCallback((variantTitle) => {
    if (!variantTitleFilter) return true;
    const vNorm = (variantTitle || "").toLowerCase().replace(/\s+/g, "");
    const rvNorm = String(variantTitleFilter.value || "").toLowerCase().replace(/\s+/g, "");
    switch (variantTitleFilter.operator) {
      case "contains": return vNorm.includes(rvNorm);
      case "not_contains": return !vNorm.includes(rvNorm);
      case "equals": return vNorm === rvNorm;
      case "not_equals": return vNorm !== rvNorm;
      case "starts_with": return vNorm.startsWith(rvNorm);
      case "ends_with": return vNorm.endsWith(rvNorm);
      default: return true;
    }
  }, [variantTitleFilter]);

  // Count only included variants (not excluded)
  const totalVariants = useMemo(() => {
    return selected.reduce((s, p) => {
      const variants = p.variants?.edges || [];
      return s + variants.filter(e => !excludedVariantIds.has(e.node.id)).length;
    }, 0);
  }, [selected, excludedVariantIds]);

  // Auto-exclude non-matching variants when variant title filter changes
  useEffect(() => {
    if (!variantTitleFilter) {
      setExcludedVariantIds(new Set());
      return;
    }
    const newExcluded = new Set();
    for (const product of filtered) {
      for (const edge of product.variants?.edges || []) {
        if (!variantMatchesFilter(edge.node.title)) {
          newExcluded.add(edge.node.id);
        }
      }
    }
    setExcludedVariantIds(newExcluded);
  }, [variantTitleFilter, filtered, variantMatchesFilter]);

  const toggleProduct = (id) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  };

  const toggleVariant = (variantId) => {
    setExcludedVariantIds((prev) => {
      const next = new Set(prev);
      next.has(variantId) ? next.delete(variantId) : next.add(variantId);
      return next;
    });
  };

  const toggleExpandProduct = (productId) => {
    setExpandedProducts((prev) => {
      const next = new Set(prev);
      next.has(productId) ? next.delete(productId) : next.add(productId);
      return next;
    });
  };

  const toggleAll = () => {
    if (selectedIds.size === filtered.length && filtered.length > 0) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filtered.map((p) => p.id)));
    }
  };

  // ── Modification management ──
  const addMod = () =>
    setModifications((prev) => [
      ...prev,
      { id: Date.now(), field: "price", type: "exact", value: "", value2: "", rounding: "none", caseInsensitive: true, createRedirect: false, compareAtOption: "none", compareAtValue: "" },
    ]);

  const updateMod = (id, key, val) =>
    setModifications((prev) =>
      prev.map((m) => {
        if (m.id !== id) return m;
        const updated = { ...m, [key]: val };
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

  // ── Build changes ──
  const changes = useMemo(() => {
    if (step !== 3) return [];
    const result = [];
    for (const product of selected) {
      for (const mod of modifications) {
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

            // Compare
            if (fieldDef.category === "numeric") {
              if (!(["cost", "weight"].includes(mod.field) && cur === "") && parseFloat(cur || "0") === parseFloat(nv)) continue;
            } else {
              if ((cur || "") === nv) continue;
            }

            result.push({
              productId: product.id,
              productTitle: product.title,
              variantId: variant.id,
              variantTitle: variant.title,
              field: mod.field,
              oldValue: ["cost", "weight"].includes(mod.field) ? cur : cur || (fieldDef.category === "numeric" ? "0" : ""),
              newValue: nv,
              modificationType: mod.type,
              ...weightContext(variant, mod.field),
            });
            // Also show compare-at price change in preview
            if (mod.field === "price" && mod.compareAtOption && mod.compareAtOption !== "none") {
              const curCompare = variant.compareAtPrice || "0";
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
  }, [step, selected, modifications, allFields, excludedVariantIds, weightContext]);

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

  const canConfigure = selectedIds.size > 0;
  const canPreview = canConfigure && modifications.length > 0 && modifications.every((m) => m.value) && titleValidationErrors.length === 0 && inventoryValidationErrors.length === 0;

  // ── Live preview ──
  const livePreview = useMemo(() => {
    if (modifications.length === 0 || !modifications.every(m => m.value)) return [];
    const examples = [];
    for (const product of selected.slice(0, 8)) {
      for (const mod of modifications) {
        const fieldDef = getFieldDef(mod.field, allFields);
        if (!fieldDef) continue;

        if (fieldDef.level === "product") {
          let cur;
          if (fieldDef.isMetafield) {
            cur = getMetafieldValue(product, fieldDef.namespace, fieldDef.key);
          } else if (mod.field === "tags") {
            cur = (product.tags || []).join(", ");
          } else {
            cur = product[mod.field] || "";
          }
          const nv = calcValue(cur, mod);
          if (nv === null || nv === cur) continue;
          examples.push({ title: product.title, variant: null, field: mod.field, oldValue: cur || "(empty)", newValue: nv });
        } else {
          for (const edge of product.variants?.edges || []) {
            const variant = edge.node;
            // Skip excluded variants (from variant title filter)
            if (excludedVariantIds.has(variant.id)) continue;
            const cur = fieldDef.accessor ? fieldDef.accessor(variant) : "";
            const nv = calcValue(cur || (fieldDef.category === "numeric" ? "0" : ""), mod);
            if (nv === null) continue;
            if (fieldDef.category === "numeric" ? !(["cost", "weight"].includes(mod.field) && cur === "") && parseFloat(cur || "0") === parseFloat(nv) : (cur || "") === nv) continue;
            examples.push({
              title: product.title,
              variant: variant.title !== "Default Title" ? variant.title : null,
              field: mod.field,
              oldValue: ["cost", "weight"].includes(mod.field) ? cur : cur || (fieldDef.category === "numeric" ? "0" : "(empty)"),
              newValue: nv,
              ...weightContext(variant, mod.field),
            });
            // Also show compare-at price change in live preview
            if (mod.field === "price" && mod.compareAtOption && mod.compareAtOption !== "none" && examples.length < 10) {
              const curCompare = variant.compareAtPrice || "0";
              let newCompare;
              if (mod.compareAtOption === "current") newCompare = cur || "0";
              else if (mod.compareAtOption === "fixed") newCompare = mod.compareAtValue || "0";
              if (newCompare && parseFloat(curCompare) !== parseFloat(newCompare)) {
                examples.push({ title: product.title, variant: variant.title !== "Default Title" ? variant.title : null, field: "compareAtPrice", oldValue: curCompare || "0", newValue: newCompare });
              }
            }
            if (examples.length >= 10) break;
          }
        }
        if (examples.length >= 10) break;
      }
      if (examples.length >= 10) break;
    }
    return examples;
  }, [selected, modifications, allFields, excludedVariantIds, weightContext]);

  // ── Execution ──
  const handleExecute = () => setShowConfirmDialog(true);

  const confirmExecute = () => {
    if (titleValidationErrors.length > 0 || inventoryValidationErrors.length > 0) {
      shopify.toast.show(titleValidationErrors[0] || inventoryValidationErrors[0], { isError: true });
      return;
    }
    setShowConfirmDialog(false);
    // Build changes fresh
    const changesToSubmit = [];
    for (const product of selected) {
      for (const mod of modifications) {
        const fieldDef = getFieldDef(mod.field, allFields);
        if (!fieldDef) continue;
        if (fieldDef.level === "product") {
          let cur;
          if (fieldDef.isMetafield) {
            cur = getMetafieldValue(product, fieldDef.namespace, fieldDef.key);
          } else if (mod.field === "tags") {
            cur = (product.tags || []).join(", ");
          } else {
            cur = product[mod.field] || "";
          }
          const nv = calcValue(cur, mod);
          if (nv === null || nv === cur) continue;
          changesToSubmit.push({ productId: product.id, productTitle: product.title, variantId: null, variantTitle: null, field: mod.field, oldValue: cur, newValue: nv, modificationType: mod.type, ...(mod.field === "handle" ? { createRedirect: mod.createRedirect !== false } : {}) });
        } else {
          for (const edge of product.variants?.edges || []) {
            const variant = edge.node;
            // Skip excluded variants (from variant title filter)
            if (excludedVariantIds.has(variant.id)) continue;
            const cur = fieldDef.accessor ? fieldDef.accessor(variant) : "";
            const nv = calcValue(cur || (fieldDef.category === "numeric" ? "0" : ""), mod);
            if (nv === null) continue;
            if (fieldDef.category === "numeric" ? !(["cost", "weight"].includes(mod.field) && cur === "") && parseFloat(cur || "0") === parseFloat(nv) : (cur || "") === nv) continue;
            changesToSubmit.push({ productId: product.id, productTitle: product.title, variantId: variant.id, variantTitle: variant.title, field: mod.field, oldValue: ["cost", "weight"].includes(mod.field) ? cur : cur || (fieldDef.category === "numeric" ? "0" : ""), newValue: nv, modificationType: mod.type, ...weightContext(variant, mod.field) });
            // Also add compare-at price change if option is set on a price modification
            if (mod.field === "price" && mod.compareAtOption && mod.compareAtOption !== "none") {
              const curCompare = variant.compareAtPrice || "0";
              let newCompare;
              if (mod.compareAtOption === "current") {
                newCompare = cur || "0"; // Set compare-at to the CURRENT price (before change)
              } else if (mod.compareAtOption === "fixed") {
                newCompare = mod.compareAtValue || "0";
              }
              if (newCompare && parseFloat(curCompare) !== parseFloat(newCompare)) {
                changesToSubmit.push({ productId: product.id, productTitle: product.title, variantId: variant.id, variantTitle: variant.title, field: "compareAtPrice", oldValue: curCompare, newValue: newCompare, modificationType: "exact" });
              }
            }
          }
        }
      }
    }
    if (changesToSubmit.length === 0) { shopify.toast.show("No changes to apply"); return; }
    setLastChanges(changesToSubmit);

    // Count unique products for progress display
    const uniqueProducts = new Set(changesToSubmit.map(c => c.productId));
    const totalProducts = uniqueProducts.size;

    // Start simulated progress bar — estimates ~0.5s per product
    setExecutionProgress({ completed: 0, total: totalProducts, currentProduct: "Starting...", errors: [] });

    // Submit via fetcher (works properly in Shopify embedded apps)
    fetcher.submit(
      { intent: "execute", changes: JSON.stringify(changesToSubmit), editName: editName || "Bulk Edit" },
      { method: "POST" }
    );
  };

  const handleRevert = () => {
    if (!lastChanges) return;
    fetcher.submit({ intent: "revert", changes: JSON.stringify(lastChanges) }, { method: "POST" });
  };

  // Simulated progress animation while server processes changes
  useEffect(() => {
    if (!executionProgress || fetcher.state === "idle") return;
    const { total } = executionProgress;
    const intervalMs = Math.max(300, Math.min(800, (total * 500) / total)); // ~0.5s per product
    const timer = setInterval(() => {
      setExecutionProgress(prev => {
        if (!prev) return null;
        const next = prev.completed + 1;
        if (next >= prev.total) {
          // Don't exceed total — wait for server response to finalize
          return { ...prev, completed: prev.total - 1, currentProduct: "Finishing up..." };
        }
        return { ...prev, completed: next, currentProduct: `Processing product ${next + 1} of ${prev.total}...` };
      });
    }, intervalMs);
    return () => clearInterval(timer);
  }, [executionProgress?.total, fetcher.state]);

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
      shopify.toast.show(fetcher.data.successCount + " changes applied" + (fetcher.data.errorCount > 0 ? ", " + fetcher.data.errorCount + " errors" : ""));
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
      setStep(1);
    }
    if (fetcher.data?.networkError) {
      setExecutionProgress(null);
      setNetworkError(fetcher.data.message);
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
                onClick={() => { if (step > s.num) setStep(s.num); }}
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
                      {FILTER_FIELDS.filter(f => !f.isMetafield).map(f => <option key={f.value} value={f.value}>{f.label}</option>)}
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
                {isSearching ? (
                  <><span style={{ display: "inline-block", width: "12px", height: "12px", border: "2px solid #2c6ecb", borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.8s linear infinite" }} /> Searching across all products...</>
                ) : (
                  <>{filterRules.length} filter{filterRules.length !== 1 ? "s" : ""} active — showing {filtered.length} {serverFilteredProducts !== null ? "matching" : `of ${products.length}`} products</>
                )}
              </div>
            )}
          </s-box>

          {/* Select all */}
          <s-box padding="base">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
              <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer" }}>
                <input type="checkbox" checked={selectedIds.size === filtered.length && filtered.length > 0} onChange={toggleAll} style={{ width: "18px", height: "18px" }} />
                <span style={{ fontWeight: 600, fontSize: "14px" }}>
                  {selectedIds.size === filtered.length && filtered.length > 0 ? "Deselect All" : "Select All"} ({filtered.length})
                </span>
              </label>
              <div style={{ display: "flex", gap: "12px", fontSize: "13px", color: "#637381" }}>
                <span>{selectedIds.size} selected</span>
                <span>{totalVariants} variant{totalVariants !== 1 ? "s" : ""}</span>
              </div>
            </div>
          </s-box>

          {/* Load all products button — hide when server-side filters are active */}
          {hasMore && serverFilteredProducts === null && (
            <s-box padding="base">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "10px 14px", backgroundColor: "#f0f5ff", borderRadius: "10px", border: "1px solid #c4d7f2", flexWrap: "wrap", gap: "8px" }}>
                <span style={{ fontSize: "13px", color: "#1a3a6b" }}>
                  Showing {products.length} of {totalProductCount} products
                </span>
                <button
                  onClick={loadAllProducts}
                  disabled={isLoadingMore}
                  style={{ ...styles.primaryBtn(!isLoadingMore), padding: "8px 16px", fontSize: "13px", whiteSpace: "nowrap" }}
                >
                  {isLoadingMore ? "Loading..." : `Load All ${totalProductCount} Products`}
                </button>
              </div>
            </s-box>
          )}

          {/* Variant filter info banner */}
          {variantTitleFilter && (
            <div style={{ padding: "8px 14px", backgroundColor: "#f0f5ff", border: "1px solid #c4d7f2", borderRadius: "8px", marginBottom: "8px", fontSize: "12px", color: "#1a3a6b" }}>
              🎯 Variant filter active — only matching variants will be edited. Click a product to expand and see/toggle individual variants.
            </div>
          )}

          {/* Product list */}
          <div style={{ maxHeight: "520px", overflowY: "auto", overflowX: "hidden", border: "1px solid #e1e3e5", borderRadius: "10px" }}>
            {filtered.map((product) => {
              const sel = selectedIds.has(product.id);
              const variants = product.variants?.edges || [];
              const vc = variants.length;
              const includedVc = variants.filter(e => !excludedVariantIds.has(e.node.id)).length;
              const img = product.featuredMedia?.preview?.image?.url;
              const priceDisplay = vc === 1
                ? `$${variants[0]?.node.price}`
                : `$${variants[0]?.node.price} – $${variants[variants.length - 1]?.node.price}`;
              const isExpanded = expandedProducts.has(product.id);
              return (
                <div key={product.id}>
                  <div style={styles.productRow(sel)} onClick={() => { toggleProduct(product.id); if (variantTitleFilter && vc > 1) toggleExpandProduct(product.id); }}>
                    <input type="checkbox" checked={sel} readOnly style={{ width: "18px", height: "18px", cursor: "pointer", flexShrink: 0 }} />
                    {img ? (
                      <img src={img} alt="" style={{ width: "36px", height: "36px", borderRadius: "6px", objectFit: "cover", flexShrink: 0, border: "1px solid #e1e3e5" }} />
                    ) : (
                      <div style={{ width: "36px", height: "36px", borderRadius: "6px", backgroundColor: "#f1f2f3", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", fontSize: "16px", color: "#babec3" }}>📦</div>
                    )}
                    <div style={{ flex: 1, minWidth: 0, overflow: "hidden" }}>
                      <div style={{ fontWeight: 600, fontSize: "13px", color: "#202223", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{product.title}</div>
                      <div style={{ fontSize: "11px", color: "#637381", display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "2px" }}>
                        {variantTitleFilter ? (
                          <span style={{ color: includedVc === vc ? "#637381" : "#2c6ecb" }}>{includedVc}/{vc} variant{vc !== 1 ? "s" : ""} selected</span>
                        ) : (
                          <span>{vc} variant{vc !== 1 ? "s" : ""}</span>
                        )}
                        {product.vendor && <span>· {product.vendor}</span>}
                      </div>
                    </div>
                    <div style={{ textAlign: "right", flexShrink: 0, minWidth: "80px" }}>
                      <div style={{ fontWeight: 600, fontSize: "12px", color: "#202223", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: "120px", marginLeft: "auto" }}>{priceDisplay}</div>
                      <span style={styles.badge(product.status === "ACTIVE" ? "success" : product.status === "DRAFT" ? "warning" : "default")}>
                        {product.status.charAt(0) + product.status.slice(1).toLowerCase()}
                      </span>
                    </div>
                    {variantTitleFilter && vc > 1 && (
                      <span style={{ fontSize: "16px", color: "#637381", flexShrink: 0 }}>{isExpanded ? "▾" : "▸"}</span>
                    )}
                  </div>
                  {/* Expandable variant list when variant filter is active */}
                  {variantTitleFilter && isExpanded && sel && (
                    <div style={{ paddingLeft: "54px", paddingRight: "12px", paddingBottom: "8px", backgroundColor: sel ? "#f8fafe" : "#fff" }}>
                      {variants.map((edge) => {
                        const v = edge.node;
                        const matches = variantMatchesFilter(v.title);
                        const included = !excludedVariantIds.has(v.id);
                        return (
                          <div key={v.id} style={{ display: "flex", alignItems: "center", gap: "8px", padding: "4px 8px", borderRadius: "6px", backgroundColor: included ? "#eef6ff" : "#f9fafb", marginBottom: "3px", opacity: included ? 1 : 0.6 }} onClick={(e) => { e.stopPropagation(); toggleVariant(v.id); }}>
                            <input type="checkbox" checked={included} readOnly style={{ width: "14px", height: "14px", cursor: "pointer" }} />
                            <span style={{ fontSize: "12px", fontWeight: included ? 600 : 400, color: included ? "#202223" : "#637381" }}>{v.title}</span>
                            <span style={{ fontSize: "11px", color: "#637381", marginLeft: "auto" }}>${v.price}</span>
                            {matches && <span style={{ fontSize: "10px", color: "#2c6ecb" }}>match</span>}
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
                <div style={{ fontSize: "15px", color: "#637381" }}>No products match your filters</div>
              </div>
            )}
          </div>

          <div style={{ backgroundColor: "#fff", borderTop: "1px solid #e1e3e5", padding: "12px 16px", marginTop: "12px", marginBottom: "100px" }}>
            {productsPerEdit !== Infinity && selectedIds.size > productsPerEdit && (
              <div style={{ padding: "10px 14px", backgroundColor: "#fff4e5", border: "1px solid #f5d680", borderRadius: "8px", marginBottom: "10px", fontSize: "13px", color: "#916a00" }}>
                ⚠️ Free plan allows up to <strong>{productsPerEdit}</strong> products per edit. You have <strong>{selectedIds.size}</strong> selected. Please deselect some products or <span onClick={() => navigate("/app/billing")} style={{ color: "#2c6ecb", fontWeight: 600, cursor: "pointer", textDecoration: "underline" }}>upgrade your plan</span> for unlimited edits.
              </div>
            )}
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
              <div style={{ fontSize: "13px", color: "#637381" }}>
                {selectedIds.size > 0 ? `Ready to configure ${selectedIds.size} product${selectedIds.size !== 1 ? "s" : ""}` : "Select at least one product to continue"}
              </div>
              <button style={{ ...styles.primaryBtn(canConfigure && !(productsPerEdit !== Infinity && selectedIds.size > productsPerEdit)), whiteSpace: "nowrap" }} onClick={() => canConfigure && !(productsPerEdit !== Infinity && selectedIds.size > productsPerEdit) && setStep(2)} disabled={!canConfigure || (productsPerEdit !== Infinity && selectedIds.size > productsPerEdit)}>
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
                  Editing {selectedIds.size} product{selectedIds.size !== 1 ? "s" : ""} ({totalVariants} variant{totalVariants !== 1 ? "s" : ""})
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
              <button onClick={() => { addMod(); setActivePreset(null); }} style={{ ...styles.primaryBtn(true), whiteSpace: "nowrap", flexShrink: 0 }}>+ Add Modification</button>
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
                    </div>

                    {/* Compare-at price option when editing Price */}
                    {mod.field === "price" && (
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
                        <span style={{ fontWeight: 600 }}>{item.title}</span>
                        {item.variant && <span style={{ color: "#637381" }}> — {item.variant}</span>}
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
                {!canPreview && modifications.length > 0 && titleValidationErrors.length === 0 && inventoryValidationErrors.length === 0 && (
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
              {selected.length} product{selected.length !== 1 ? "s" : ""} selected • {totalVariants} variant{totalVariants !== 1 ? "s" : ""} total • {modifications.length} modification{modifications.length !== 1 ? "s" : ""} configured
            </div>
          </s-box>

          {/* Active Filters - only show when filters have actual values */}
          {filterRules.filter(r => r.value && r.value.trim() !== "").length > 0 && (
            <s-box padding="base">
              <div style={{ fontWeight: 600, fontSize: "14px", marginBottom: "8px" }}>🔍 Active Filters</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                {filterRules.map((rule, idx) => {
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

          {/* Notice when some selected products have no changes (BUG-029) */}
          {changes.length > 0 && new Set(changes.map(c => c.productId)).size < selected.length && (
            <s-box padding="base">
              <div style={{ padding: "12px 16px", backgroundColor: "#f0f5ff", border: "1px solid #c4d7f2", borderRadius: "10px" }}>
                <div style={{ fontWeight: 700, color: "#1a3a6b", marginBottom: "4px", fontSize: "13px" }}>
                  ℹ️ {selected.length - new Set(changes.map(c => c.productId)).size} product{selected.length - new Set(changes.map(c => c.productId)).size !== 1 ? "s" : ""} excluded — already at target value
                </div>
                <div style={{ fontSize: "12px", color: "#4a5568", lineHeight: "1.5" }}>
                  You selected {selected.length} products, but only {new Set(changes.map(c => c.productId)).size} will be updated. The excluded products already have the target value for the configured modification, so no change is needed.
                </div>
              </div>
            </s-box>
          )}

          {/* Diagnostic when 0 changes */}
          {changes.length === 0 && selected.length > 0 && modifications.length > 0 && (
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
                  <div style={{ fontSize: "28px", fontWeight: 700 }}>{new Set(changes.map(c => c.productId)).size}</div>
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
            <div style={{ fontWeight: 600, fontSize: "14px", marginBottom: "8px" }}>Modifications Applied</div>
            {modifications.map((mod, idx) => {
              const fd = getFieldDef(mod.field, allFields);
              return (
                <div key={mod.id} style={{ padding: "10px 14px", marginBottom: "6px", borderRadius: "8px", backgroundColor: "#f6f6f7", fontSize: "14px" }}>
                  <strong>{idx + 1}.</strong> {fd?.icon} {fd?.label} → {getChangeTypes(mod.field, allFields).find(ct => ct.value === mod.type)?.label}: <strong>{mod.value}</strong>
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
                  <div style={{ fontSize: "13px" }}>Go back and adjust your settings.</div>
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

          {/* Progress Bar — shown during execution */}
          {executionProgress && (
            <s-box padding="base">
              <div style={{ padding: "20px", backgroundColor: "#f0f7ff", border: "1px solid #c4d7f2", borderRadius: "12px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
                  <div style={{ fontWeight: 700, fontSize: "15px", color: "#1a3a6b" }}>Applying Changes...</div>
                  <div style={{ fontSize: "14px", fontWeight: 600, color: "#2c6ecb" }}>
                    {executionProgress.completed} / {executionProgress.total} products
                  </div>
                </div>
                {/* Progress bar track */}
                <div style={{ width: "100%", height: "12px", backgroundColor: "#e1e8f0", borderRadius: "6px", overflow: "hidden", position: "relative" }}>
                  <div style={{
                    width: `${executionProgress.total > 0 ? (executionProgress.completed / executionProgress.total) * 100 : 0}%`,
                    height: "100%",
                    background: "linear-gradient(90deg, #2c6ecb, #008060)",
                    borderRadius: "6px",
                    transition: "width 0.4s ease",
                    position: "relative",
                  }}>
                    <div style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, background: "linear-gradient(90deg, transparent, rgba(255,255,255,0.3), transparent)", animation: "shimmer 1.5s infinite" }} />
                  </div>
                </div>
                {/* Percentage */}
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "8px" }}>
                  <div style={{ fontSize: "12px", color: "#637381", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "70%" }}>
                    Updating: {executionProgress.currentProduct}
                  </div>
                  <div style={{ fontSize: "13px", fontWeight: 600, color: "#2c6ecb" }}>
                    {executionProgress.total > 0 ? Math.round((executionProgress.completed / executionProgress.total) * 100) : 0}%
                  </div>
                </div>
              </div>
              <style>{`@keyframes shimmer { 0% { transform: translateX(-100%); } 100% { transform: translateX(100%); } }`}</style>
            </s-box>
          )}

          {/* Warning — hidden during execution */}
          {!executionProgress && (
            <s-box padding="base">
              <div style={{ padding: "14px 16px", backgroundColor: "#fef8e8", border: "1px solid #f5d680", borderRadius: "10px" }}>
                <div style={{ fontWeight: 700, color: "#916a00", marginBottom: "4px" }}>Before you execute</div>
                <div style={{ fontSize: "13px", color: "#4a3800" }}>
                  This will update <strong>{changes.length}</strong> field{changes.length !== 1 ? "s" : ""} across <strong>{new Set(changes.map(c => c.productId)).size}</strong> product{new Set(changes.map(c => c.productId)).size !== 1 ? "s" : ""}. Changes take effect immediately. You can undo from the results page.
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
                disabled={changes.length === 0 || !!executionProgress}
              >
                {executionProgress ? `Applying... ${executionProgress.completed}/${executionProgress.total}` : `Apply ${changes.length} Change${changes.length !== 1 ? "s" : ""}`}
              </button>
            </div>
          </div>

          {/* Confirm dialog */}
          {showConfirmDialog && (
            <div style={{ position: "fixed", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 9999 }}>
              <div style={{ backgroundColor: "white", borderRadius: "16px", padding: "24px", maxWidth: "420px", width: "90%", boxShadow: "0 20px 60px rgba(0,0,0,0.3)" }}>
                <div style={{ fontSize: "18px", fontWeight: 700, marginBottom: "8px" }}>Confirm Bulk Update</div>
                <div style={{ fontSize: "14px", color: "#637381", marginBottom: "20px" }}>
                  You are about to update <strong>{changes.length}</strong> field{changes.length !== 1 ? "s" : ""} across <strong>{selected.length}</strong> product{selected.length !== 1 ? "s" : ""}. This takes effect immediately.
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
                  <s-text variant="headingLg" fontWeight="bold">Connection Interrupted</s-text>
                  <div style={{ fontSize: "14px", color: "#637381", marginTop: "8px", maxWidth: "480px", margin: "8px auto 0" }}>
                    {networkError || "The connection was lost during execution. Some changes may have been applied."}
                  </div>
                </>
              ) : (
                <>
                  <div style={{ fontSize: "40px", marginBottom: "12px", lineHeight: 1 }}>{executionResult.errorCount === 0 ? "✅" : "⚠️"}</div>
                  <s-text variant="headingLg" fontWeight="bold">
                    {executionResult.errorCount === 0 ? "All Changes Applied Successfully" : "Changes Applied with Some Errors"}
                  </s-text>
                </>
              )}
            </div>
          </s-box>

          {/* Network error guidance */}
          {(networkError || executionResult.networkError) && (
            <s-box padding="base">
              <div style={{ padding: "16px", backgroundColor: "#fef8e8", border: "1px solid #f5d680", borderRadius: "10px" }}>
                <div style={{ fontWeight: 700, color: "#916a00", marginBottom: "8px" }}>What happened?</div>
                <div style={{ fontSize: "13px", color: "#4a3800", lineHeight: "1.6" }}>
                  Your internet connection dropped while changes were being applied. The server may have processed some or all of your changes before the connection was lost.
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
                  <div style={{ fontSize: "13px", color: "#637381", marginTop: "4px" }}>Products Processed</div>
                </div>
              </div>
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
              {lastChanges && !networkError && !executionResult.networkError && (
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
  return boundary.headers(headersArgs);
};
