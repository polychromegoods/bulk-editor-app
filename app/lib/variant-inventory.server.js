import {
  INVENTORY_EDIT_FIELDS, WEIGHT_UNITS, decodeInventoryValue, encodeInventoryValue, nonNegativeNumber,
} from "./variant-inventory";

async function readVariants(admin, ids, includeCost, includeWeight, operation) {
  const variants = new Map();
  for (let offset = 0; offset < ids.length; offset += 250) {
    const response = await admin.graphql(`#graphql
      query ${operation}($ids: [ID!]!, $includeCost: Boolean!, $includeWeight: Boolean!) {
        nodes(ids: $ids) {
          ... on ProductVariant {
            id product { id }
            inventoryItem {
              id
              unitCost @include(if: $includeCost) { amount currencyCode }
              measurement @include(if: $includeWeight) { weight { value unit } }
            }
          }
        }
      }`, { variables: { ids: ids.slice(offset, offset + 250), includeCost, includeWeight } });
    const result = await response.json();
    if (result.errors?.length) throw new Error(result.errors.map(error => error.message).join("; "));
    if (!Array.isArray(result.data?.nodes)) throw new Error("Could not read variant cost/weight. Check product and inventory permissions, then reload.");
    for (const variant of result.data.nodes.filter(Boolean)) variants.set(variant.id, variant);
  }
  return variants;
}

function numericEqual(left, right) {
  if (left === null || right === null) return left === right;
  return Number(left) === Number(right);
}

function weightState(variant, allowUnset = false) {
  const weight = variant.inventoryItem?.measurement?.weight;
  if (allowUnset && variant.inventoryItem?.measurement && "weight" in variant.inventoryItem.measurement && weight === null) {
    return { value: null, unit: null };
  }
  if (!weight || !WEIGHT_UNITS.includes(weight.unit) || !Number.isFinite(weight.value)) {
    throw new Error("Current weight and unit are unavailable. Check inventory access and reload; no weight was guessed.");
  }
  return { value: weight.value, unit: weight.unit };
}

export async function prepareVariantInventoryChanges(admin, productId, changes) {
  const plans = new Map();
  if (!changes.length) return plans;
  const includeCost = changes.some(change => change.field === "cost");
  const includeWeight = changes.some(change => change.field === "weight" || change.field === "weightUnit");
  const ids = [...new Set(changes.map(change => change.variantId))];
  const variants = await readVariants(admin, ids, includeCost, includeWeight, "VariantInventoryBefore");
  const grouped = new Map();
  for (const change of changes) {
    if (!INVENTORY_EDIT_FIELDS.includes(change.field)) throw new Error("Unsupported variant inventory field.");
    if (!grouped.has(change.variantId)) grouped.set(change.variantId, []);
    grouped.get(change.variantId).push(change);
  }
  for (const [id, edits] of grouped) {
    const variant = variants.get(id);
    if (!variant?.inventoryItem || variant.product?.id !== productId) throw new Error("A selected variant is missing or belongs to another product. Reload before editing.");
    const item = variant.inventoryItem;
    const input = { id, inventoryItem: {} };
    const before = {};
    const after = {};
    const fields = new Set();
    let oldWeight, nextWeight, restoreWeight;
    if (edits.some(edit => edit.field !== "cost")) {
      const allowUnset = (edits.some(edit => edit.field === "weight") && edits.some(edit => edit.field === "weightUnit"))
        || edits.some(edit => edit.field !== "cost" && decodeInventoryValue(edit.newValue)?.value === null);
      oldWeight = weightState(variant, allowUnset);
      nextWeight = { ...oldWeight };
    }
    for (const edit of edits) {
      if (fields.has(edit.field)) throw new Error(`Use one ${edit.field} modification per edit so the preview and saved value agree.`);
      fields.add(edit.field);
      const expected = decodeInventoryValue(edit.oldValue);
      const target = decodeInventoryValue(edit.newValue);
      if ((expected && expected.field !== edit.field) || (target && target.field !== edit.field)) throw new Error("The inventory history field does not match this undo request.");
      if (edit.field === "cost") {
        if (!("unitCost" in item)) throw new Error("Cost is unavailable. Check View product costs permission and reload.");
        const current = item.unitCost?.amount ?? null;
        const expectedCost = expected ? expected.value : (edit.oldValue === "" ? null : edit.oldValue);
        if (!numericEqual(current, expectedCost)) throw new Error("Variant cost changed since this edit was prepared. Reload before applying or undoing it.");
        const value = target ? target.value : String(nonNegativeNumber(edit.newValue, "Cost per item"));
        input.inventoryItem.cost = value === null ? null : String(value);
        before.cost = encodeInventoryValue("cost", current);
        after.cost = encodeInventoryValue("cost", value);
      } else {
        const matches = expected
          ? numericEqual(oldWeight.value, expected.value) && oldWeight.unit === (expected.unit ?? null)
          : edit.field === "weight" ? numericEqual(oldWeight.value, edit.oldValue === "" ? null : edit.oldValue) : oldWeight.unit === (edit.oldValue || null);
        if (!matches || (edit.oldUnit && edit.oldUnit !== oldWeight.unit)
          || (edit.oldWeight != null && !numericEqual(edit.oldWeight, oldWeight.value))) {
          throw new Error("Variant weight or unit changed since this edit was prepared. Reload before applying or undoing it.");
        }
        if (target) {
          if (restoreWeight && (restoreWeight.unit !== (target.unit ?? null) || !numericEqual(restoreWeight.value, target.value))) throw new Error("Conflicting weight undo snapshots.");
          restoreWeight = { value: target.value, unit: target.unit ?? null };
          nextWeight = { ...restoreWeight };
        } else if (edit.field === "weight") {
          nextWeight.value = nonNegativeNumber(edit.newValue, "Weight");
        } else {
          if (!WEIGHT_UNITS.includes(edit.newValue)) throw new Error("Weight Unit must be g, kg, oz or lb.");
          nextWeight.unit = edit.newValue;
        }
        before[edit.field] = encodeInventoryValue(edit.field, oldWeight.value, oldWeight.unit);
      }
    }
    if (nextWeight) {
      if (!restoreWeight && (!Number.isFinite(nextWeight.value) || !WEIGHT_UNITS.includes(nextWeight.unit))) {
        throw new Error("An unset weight needs both Weight and Weight Unit modifications. No number or unit was guessed.");
      }
      input.inventoryItem.measurement = { weight: nextWeight.value === null ? null : nextWeight };
      for (const field of fields) {
        if (field !== "cost") after[field] = encodeInventoryValue(field, nextWeight.value, nextWeight.unit);
      }
    }
    plans.set(id, { input, before, after, productId, fields: [...fields] });
  }
  return plans;
}

export function mergeVariantInventoryInput(variantInput, plan) {
  variantInput.inventoryItem = { ...variantInput.inventoryItem, ...plan.input.inventoryItem };
}

export async function verifyVariantInventoryChanges(admin, plans) {
  if (!plans.size) return;
  const entries = [...plans.values()];
  const includeCost = entries.some(plan => plan.fields.includes("cost"));
  const includeWeight = entries.some(plan => plan.fields.some(field => field !== "cost"));
  const saved = await readVariants(admin, [...plans.keys()], includeCost, includeWeight, "VerifyVariantInventory");
  for (const [id, plan] of plans) {
    const variant = saved.get(id);
    if (!variant?.inventoryItem || variant.product?.id !== plan.productId) throw new Error("Shopify did not confirm the saved variant inventory data. Check the product before retrying.");
    if (plan.fields.includes("cost")) {
      if (!("unitCost" in variant.inventoryItem) || !numericEqual(variant.inventoryItem.unitCost?.amount ?? null, plan.input.inventoryItem.cost)) {
        throw new Error("Shopify did not confirm the expected saved cost. Check the product before retrying.");
      }
    }
    if (plan.fields.some(field => field !== "cost")) {
      const expected = plan.input.inventoryItem.measurement.weight;
      const weight = weightState(variant, expected === null);
      if (expected === null ? weight.value !== null : weight.unit !== expected.unit || !numericEqual(weight.value, expected.value)) {
        throw new Error("Shopify did not confirm the expected saved weight and unit. Check the product before retrying.");
      }
    }
  }
}
