/* eslint-disable react/prop-types -- Internal wizard props are derived from the reviewed size catalog. */
import { useId } from "react";
import { sizeGroups } from "../lib/size-pricing";

const styles = {
  field: {
    width: "100%",
    minWidth: 0,
    minHeight: "44px",
    padding: "10px 12px",
    borderRadius: "8px",
    border: "1px solid #c4cdd5",
    backgroundColor: "white",
    color: "#202223",
    fontFamily: "inherit",
    fontSize: "16px",
    boxSizing: "border-box",
  },
  label: { display: "block", fontSize: "13px", fontWeight: 600, marginBottom: "4px" },
  help: { margin: 0, fontSize: "13px", lineHeight: 1.5, color: "#637381" },
  feedback: {
    margin: 0,
    padding: "10px 12px",
    border: "1px solid #e1e3e5",
    borderRadius: "8px",
    backgroundColor: "#f9fafb",
    fontSize: "13px",
    lineHeight: 1.5,
  },
};

// Preserve the supplied decimal precision; this editor never rounds prices.
function currentPriceRange({ minPrice, maxPrice }) {
  const min = minPrice == null || minPrice === "" ? null : String(minPrice);
  const max = maxPrice == null || maxPrice === "" ? null : String(maxPrice);
  if (min === null && max === null) return "Unavailable";
  if (min === null) return max;
  if (max === null || min === max) return min;
  return `${min} – ${max}`;
}

export default function SizePriceEditor({ catalog, mod, onOptionChange, onPriceChange }) {
  const id = useId();
  const optionKey = mod.sizeOptionKey || "";
  const options = catalog?.options || [];
  const selectedOption = options.find((option) => option.key === optionKey);
  const groups = selectedOption ? sizeGroups(catalog, optionKey) : [];
  const coveredCount = groups.reduce((total, group) => total + Number(group.count || 0), 0);
  const missingCount = selectedOption ? Math.max(0, Number(catalog.total || 0) - coveredCount) : 0;

  return (
    <section aria-labelledby={`${id}-title`} style={{ minWidth: 0, color: "#202223" }}>
      <h3 id={`${id}-title`} style={{ margin: "0 0 8px", fontSize: "15px", fontWeight: 600 }}>
        Set prices by size
      </h3>
      <p id={`${id}-help`} style={styles.help}>
        Choose the option that represents size. Groups use exact option values from selected variants,
        not variant titles. Prices are in your shop currency. Leave a new price blank to keep it
        unchanged; 0 is allowed. Prices are not rounded automatically.
      </p>

      <label style={{ display: "block", marginTop: "12px" }}>
        <span style={styles.label}>Size option</span>
        <select
          aria-label="Size option"
          aria-describedby={`${id}-help`}
          value={optionKey}
          onChange={(event) => onOptionChange(event.target.value)}
          disabled={options.length === 0}
          style={styles.field}
        >
          <option value="">Choose a size option…</option>
          {optionKey && !selectedOption && (
            <option value={optionKey} disabled>Selected option is unavailable</option>
          )}
          {options.map((option) => (
            <option key={option.key} value={option.key}>{option.label}</option>
          ))}
        </select>
      </label>

      <div style={{ display: "grid", gap: "10px", marginTop: "12px", minWidth: 0 }}>
        {options.length === 0 ? (
          <p role="status" style={styles.feedback}>
            No usable size option is available in the selected variants. Select variants with an
            explicit size option; sizes will not be guessed from titles.
          </p>
        ) : !selectedOption ? (
          <p role="status" style={styles.feedback}>
            {optionKey
              ? "The selected option is no longer available. Choose another size option."
              : "Choose a size option above to see its values and enter prices."}
          </p>
        ) : groups.length === 0 ? (
          <p role="status" style={styles.feedback}>
            No usable values were found for this option in the selected variants. Choose another
            option or change your selection.
          </p>
        ) : null}

        {missingCount > 0 && (
          <p role="status" style={styles.feedback}>
            {missingCount} selected {missingCount === 1 ? "variant lacks" : "variants lack"} the
            {" “"}{selectedOption.label}{"” option and will remain unchanged."}
          </p>
        )}

        {groups.map((group, index) => {
          const value = Object.hasOwn(mod.sizePrices ?? {}, group.key) ? mod.sizePrices[group.key] : "";
          const invalid = value.trim() !== "" && !/^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(value.trim());
          return <div
            key={group.key}
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: "12px",
              padding: "12px",
              border: "1px solid #e1e3e5",
              borderRadius: "8px",
              backgroundColor: "white",
              minWidth: 0,
            }}
          >
            <div style={{ flex: "2 1 180px", minWidth: 0, overflowWrap: "anywhere" }}>
              <div style={{ fontSize: "14px", fontWeight: 600, whiteSpace: "pre-wrap" }}>
                {group.label}
              </div>
              <p id={`${id}-group-${index}`} style={{ ...styles.help, marginTop: "4px" }}>
                {group.count} {Number(group.count) === 1 ? "variant" : "variants"}
                {" · Current price: "}{currentPriceRange(group)}
              </p>
            </div>
            <label style={{ display: "block", flex: "1 1 160px", minWidth: 0 }}>
              <span style={styles.label}>New price</span>
              <input
                type="text"
                inputMode="decimal"
                autoComplete="off"
                spellCheck={false}
                aria-label={`New price for ${group.label}`}
                aria-invalid={invalid || undefined}
                aria-describedby={`${id}-group-${index} ${id}-help${invalid ? ` ${id}-error-${index}` : ""}`}
                value={value}
                onChange={(event) => onPriceChange(group.key, event.target.value)}
                style={styles.field}
              />
              {invalid && <span id={`${id}-error-${index}`} style={{fontSize:"12px", color:"#a12622"}}>Enter a nonnegative price with up to two decimal places.</span>}
            </label>
          </div>;
        })}
      </div>
    </section>
  );
}
