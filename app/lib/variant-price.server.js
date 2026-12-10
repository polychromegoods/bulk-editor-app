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

function normalizedOption(option) {
  if (!option || typeof option !== "object" || Array.isArray(option)
      || typeof option.name !== "string" || !option.name.trim()
      || typeof option.value !== "string" || !option.value.trim()) {
    throw fail("The reviewed or live size option data is missing or malformed.");
  }
  return { name: option.name.trim().toLowerCase(), value: option.value.trim().toLowerCase() };
}

function reviewedSizeOption(change) {
  const bySize = change.modificationType === "by_size";
  if (!bySize && !Object.prototype.hasOwnProperty.call(change, "sizeOption")) return null;
  if (!bySize || change.field !== "price") {
    throw fail("The size option context is inconsistent with this price edit.");
  }
  const option = normalizedOption(change.sizeOption);
  // Require the planner's canonical decimal string; do not coerce, trim, round,
  // or convert through Number (which would lose precision for large amounts).
  if (typeof change.newValue !== "string" || change.newValue !== change.newValue.trim()
      || !/^(?:0|[1-9]\d*)\.\d{2}$/.test(change.newValue)) {
    throw fail("The by-size price must be a nonnegative amount in canonical 0.00 format.");
  }
  return option;
}

function verifySizeOption(variant, reviewed) {
  if (!Array.isArray(variant.selectedOptions) || !variant.selectedOptions.length) {
    throw fail("The live size option data is missing or malformed.");
  }
  const options = new Map();
  for (const raw of variant.selectedOptions) {
    const option = normalizedOption(raw);
    if (options.has(option.name)) throw fail("The live size option data is ambiguous.");
    options.set(option.name, option.value);
  }
  // Match by option name, not title, position, or a substring of another size.
  // A harmless reorder is allowed; renamed options or changed membership are not.
  if (options.get(reviewed.name) !== reviewed.value) {
    throw fail("Variant size option changed since this edit was reviewed.");
  }
}

export async function preflightVariantPriceChanges(admin, productId, changes) {
  const sizeOptions = new Map();
  for (const change of changes) {
    const option = reviewedSizeOption(change);
    if (option) sizeOptions.set(change, option);
  }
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
            ... on ProductVariant { id product { id } price compareAtPrice selectedOptions { name value } }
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
    const sizeOption = sizeOptions.get(change);
    if (sizeOption) verifySizeOption(variant, sizeOption);
  }
}

function savedPriceError(reason) {
  // This runs after Shopify accepted a mutation. Never claim nothing was applied
  // or retry a write when its saved state cannot be established.
  return new Error(`Shopify did not confirm the expected saved by-size price. ${reason} Check the product before retrying.`);
}

function savedAmount(value) {
  try {
    return amount(value, "price");
  } catch {
    // Keep preflight's "nothing was applied" wording out of post-write errors.
    throw savedPriceError("A selected variant's price is missing or invalid.");
  }
}

export async function verifyVariantPriceChanges(admin, productId, changes) {
  // Ordinary price/compare-at edits keep their existing verification behavior.
  const bySizeChanges = changes.filter(change => change.field === "price" && change.modificationType === "by_size");
  if (!bySizeChanges.length) return;
  if (typeof productId !== "string" || !productId) throw savedPriceError("The expected product is missing.");

  const prices = new Map();
  const reviewed = new Map();
  for (const change of bySizeChanges) {
    if (typeof change.variantId !== "string" || !change.variantId) {
      throw savedPriceError("A selected price variant is missing.");
    }
    const expectedPrice = savedAmount(change.newValue);
    if (prices.has(change.variantId) && prices.get(change.variantId) !== expectedPrice) {
      throw savedPriceError("The selected variant has conflicting expected prices.");
    }
    prices.set(change.variantId, expectedPrice);
    reviewed.set(change.variantId, change);
  }

  const ids = [...prices.keys()];
  for (let offset = 0; offset < ids.length; offset += 250) {
    const chunk = ids.slice(offset, offset + 250);
    let result;
    try {
      const response = await admin.graphql(`#graphql
        query VerifyVariantPrices($ids: [ID!]!) {
          nodes(ids: $ids) {
            ... on ProductVariant { id product { id } price }
          }
        }`, { variables: { ids: chunk } });
      result = await response.json();
    } catch {
      throw savedPriceError("The selected variants' saved prices could not be read.");
    }
    if (result?.errors?.length || !Array.isArray(result?.data?.nodes)
        || result.data.nodes.length !== chunk.length) {
      throw savedPriceError("Shopify did not return a complete saved price check.");
    }

    const expected = new Set(chunk);
    for (const variant of result.data.nodes) {
      if (!variant || !expected.delete(variant.id) || variant.product?.id !== productId) {
        throw savedPriceError("A selected price variant is missing, unrelated, duplicated, or belongs to another product.");
      }
      // Compare each ID's own target, not an unordered set of returned amounts.
      if (savedAmount(variant.price) !== prices.get(variant.id)) {
        const change = reviewed.get(variant.id);
        throw savedPriceError(`The saved price for ${change.variantTitle || variant.id} does not match: reviewed $${change.newValue}, Shopify returned $${variant.price}.`);
      }
    }
    if (expected.size) throw savedPriceError("A selected price variant is missing.");
  }
}
