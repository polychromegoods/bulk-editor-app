const PRICE_FIELDS = new Set(["price", "compareAtPrice"]);
const RELOAD = "Reload Bulk Editor and review this product again; nothing was applied to this product.";

function fail(message) {
  return new Error(`${message} ${RELOAD}`);
}

// Compare decimal amounts without rounding, string-format differences, or
// Number's loss of precision. An unset compare-at is not an actual zero.
function amount(value, field) {
  if (field === "compareAtPrice" && (value === null || value === "")) return null;
  if ((typeof value !== "string" && typeof value !== "number")
      || (typeof value === "number" && (!Number.isFinite(value) || value < 0))) {
    throw fail(`The reviewed or live variant ${field} is unavailable.`);
  }
  const text = String(value).trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) throw fail(`The reviewed or live variant ${field} is invalid.`);
  const [whole, fraction = ""] = text.split(".");
  return `${whole.replace(/^0+(?=\d)/, "")}.${fraction.replace(/0+$/, "")}`;
}

export async function preflightVariantPriceChanges(admin, productId, changes) {
  const priceChanges = changes.filter(change => PRICE_FIELDS.has(change.field));
  if (!priceChanges.length) return;
  const ids = [...new Set(priceChanges.map(change => change.variantId))];
  if (ids.some(id => typeof id !== "string" || !id)) throw fail("A selected price variant is missing.");
  const variants = new Map();

  // Read only IDs with reviewed price rows, never a product's sibling connection.
  // Finish every chunk before returning to the caller's first product mutation.
  for (let offset = 0; offset < ids.length; offset += 250) {
    const chunk = ids.slice(offset, offset + 250);
    let result;
    try {
      const response = await admin.graphql(`#graphql
        query VariantPricesBefore($ids: [ID!]!) {
          nodes(ids: $ids) {
            ... on ProductVariant { id product { id } price compareAtPrice }
          }
        }`, { variables: { ids: chunk } });
      result = await response.json();
    } catch {
      throw fail("The selected variants' live prices could not be checked.");
    }
    if (result?.errors?.length || !Array.isArray(result?.data?.nodes)
        || result.data.nodes.length !== chunk.length) {
      throw fail("Shopify did not return a complete live price check.");
    }
    const expected = new Set(chunk);
    for (const variant of result.data.nodes) {
      if (!variant || !expected.delete(variant.id) || variant.product?.id !== productId) {
        throw fail("A selected price variant is missing or belongs to another product.");
      }
      variants.set(variant.id, variant);
    }
    if (expected.size) throw fail("A selected price variant is missing.");
  }

  for (const change of priceChanges) {
    const variant = variants.get(change.variantId);
    if (amount(variant[change.field], change.field) !== amount(change.oldValue, change.field)) {
      throw fail(`Variant ${change.field} changed since this edit was reviewed.`);
    }
  }
}
