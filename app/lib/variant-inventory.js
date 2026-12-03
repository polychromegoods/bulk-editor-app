export const WEIGHT_UNITS = ["GRAMS", "KILOGRAMS", "OUNCES", "POUNDS"];
export const WEIGHT_UNIT_LABELS = { GRAMS: "g", KILOGRAMS: "kg", OUNCES: "oz", POUNDS: "lb" };
export const INVENTORY_EDIT_FIELDS = ["cost", "weight", "weightUnit"];
export const VARIANT_INVENTORY_FIELDS = [
  { value: "cost", label: "Cost per item", category: "numeric", level: "variant", accessor: variant => variant.inventoryItem?.unitCost?.amount ?? "" },
  { value: "weight", label: "Weight", category: "numeric", level: "variant", accessor: variant => {
    const value = variant.inventoryItem?.measurement?.weight?.value;
    return value == null ? "" : String(value);
  } },
  { value: "weightUnit", label: "Weight Unit", category: "select", level: "variant", options: WEIGHT_UNITS,
    accessor: variant => variant.inventoryItem?.measurement?.weight?.unit ?? "" },
];
const PREFIX = "variant-inventory:v1:";

export function encodeInventoryValue(field, value, unit) {
  return PREFIX + JSON.stringify({ field, value, ...(unit ? { unit } : {}) });
}

export function decodeInventoryValue(value) {
  if (typeof value !== "string" || !value.startsWith(PREFIX)) return null;
  try {
    const decoded = JSON.parse(value.slice(PREFIX.length));
    if (!INVENTORY_EDIT_FIELDS.includes(decoded.field)) return null;
    if (decoded.field === "cost") {
      if (decoded.value !== null && (decoded.value === "" || !Number.isFinite(Number(decoded.value)) || Number(decoded.value) < 0)) return null;
    } else if (decoded.value === null) {
      if (decoded.unit != null) return null;
    } else if (!Number.isFinite(decoded.value) || decoded.value < 0 || !WEIGHT_UNITS.includes(decoded.unit)) return null;
    return decoded;
  } catch { return null; }
}

export function displayInventoryValue(value) {
  const snapshot = decodeInventoryValue(value);
  if (!snapshot) return value;
  if (snapshot.field === "cost") return snapshot.value == null ? "(not set)" : String(snapshot.value);
  if (snapshot.value === null) return "(not set)";
  if (snapshot.field === "weightUnit") return WEIGHT_UNIT_LABELS[snapshot.unit];
  return `${snapshot.value} ${WEIGHT_UNIT_LABELS[snapshot.unit]}`;
}

export function nonNegativeNumber(value, label) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) throw new Error(`${label} needs a number.`);
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error(`${label} must be a finite number of zero or more.`);
  return number;
}
