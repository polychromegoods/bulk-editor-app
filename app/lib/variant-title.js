import { displayInventoryValue } from "./variant-inventory";

// Shopify derives a variant title from its ordered selected option values.
// Never send a writable `title` field for a ProductVariant.
const SNAPSHOT_PREFIX = "variant-title:v1:";

export const VARIANT_TITLE_FIELD = {
  value: "variantTitle",
  label: "Variant Title",
  category: "text",
  level: "variant",
  accessor: (variant) => variant.title || "",
};

export function parseVariantTitle(title, selectedOptions) {
  if (typeof title !== "string" || !title.trim()) {
    throw new Error("Variant Title cannot be empty.");
  }
  if (!selectedOptions?.length || selectedOptions.some(option => !option.name)) {
    throw new Error("Variant options are unavailable. Reload the products and try again.");
  }
  // A slash is valid within a single option (e.g. Blue/White or 15 / 20 oz).
  const values = selectedOptions.length === 1 ? [title] : title.split(" / ");
  if (values.length !== selectedOptions.length) {
    throw new Error(`Variant Title must contain ${selectedOptions.length} option values in order (${selectedOptions.map(option => option.name).join(" / ")}), separated by " / ".`);
  }
  if (values.some(value => !value.trim() || value !== value.trim())) {
    throw new Error("Every variant option must have a value without leading or trailing spaces.");
  }
  return values.map((value, index) => ({ name: selectedOptions[index].name, value }));
}

export function titleFromOptions(selectedOptions) {
  return selectedOptions.map(option => option.value).join(" / ");
}

// Reuse the existing string history columns without a production DB migration.
// Exact original options allow undo even if an option itself contains " / ".
export function encodeVariantTitle(title, selectedOptions) {
  return SNAPSHOT_PREFIX + JSON.stringify({ title, selectedOptions });
}

export function decodeVariantTitle(value) {
  if (typeof value !== "string" || !value.startsWith(SNAPSHOT_PREFIX)) return null;
  try {
    const snapshot = JSON.parse(value.slice(SNAPSHOT_PREFIX.length));
    if (typeof snapshot.title !== "string" || !Array.isArray(snapshot.selectedOptions)
      || !snapshot.selectedOptions.length
      || snapshot.selectedOptions.some(option => typeof option.name !== "string" || typeof option.value !== "string")) return null;
    return snapshot;
  } catch {
    return null;
  }
}

export function displayHistoryValue(value) {
  return decodeVariantTitle(value)?.title ?? displayInventoryValue(value);
}

export function variantUpdateErrors(result) {
  if (result.errors?.length) return result.errors;
  const payload = result.data?.productVariantsBulkUpdate;
  if (!payload) return [{ message: "Shopify did not return a variant update result. Please verify the product before retrying." }];
  return payload.userErrors || [];
}
