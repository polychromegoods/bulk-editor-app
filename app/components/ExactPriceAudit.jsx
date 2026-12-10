import React, { useId, useState } from "react";

const styles = {
  panel: { minWidth: 0, padding: "16px", border: "1px solid #d2d5d8", borderRadius: "12px", background: "#fff", color: "#202223" },
  heading: { margin: "0 0 8px", fontSize: "18px", lineHeight: 1.4 },
  text: { margin: "6px 0", fontSize: "14px", lineHeight: 1.5 },
  help: { margin: "6px 0", fontSize: "13px", lineHeight: 1.5, color: "#616161" },
  error: { border: "1px solid #8e1f0b", padding: "12px", borderRadius: "8px", background: "#fff4f4", marginTop: "12px" },
  cell: { padding: "10px 12px", textAlign: "left", borderBottom: "1px solid #e1e3e5", verticalAlign: "top" },
  button: { minHeight: "44px", padding: "8px 12px", border: "1px solid #8c9196", borderRadius: "8px", background: "#f7f7f7", color: "#202223", font: "inherit", fontSize: "13px" },
};
const count = value => value.toLocaleString("en-US");
const noun = (value, singular, plural = `${singular}s`) => `${count(value)} ${value === 1 ? singular : plural}`;
// Keep additional precision visible rather than displaying a different price.
const price = value => value === null ? "Unavailable" : `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 20 })}`;
const problems = {
  invalid_target: "The exact target price is invalid.",
  invalid_selection: "The selected product snapshot is unreadable.",
  unreadable_variants: "A selected product's variant list is unavailable.",
  invalid_identity: "A selected product or variant ID is missing.",
  duplicate_selected_variant: "A variant appears more than once in the selection.",
  unreadable_price: "A selected variant's current price is unreadable.",
  invalid_changes: "The planned change list is unreadable.",
  unexpected_change: "The plan contains a change outside this exact-price edit.",
  duplicate_change: "The plan changes the same variant more than once.",
  unnecessary_change: "The plan contains a change for a variant that needs no verified price change.",
  out_of_selection_change: "The plan contains a variant outside the frozen selection.",
  before_mismatch: "A planned before-price differs from the selected variant's current price.",
  after_mismatch: "A planned after-price differs from the exact target.",
  missing_change: "A selected variant with a different price is missing from the plan.",
};

/** Read-only audit of the full frozen selection, never the ten-row preview. */
export default function ExactPriceAudit({ audit }) {
  const id = useId();
  const [differentOnly, setDifferentOnly] = useState(false);
  if (!audit) return null;
  const groups = differentOnly
    ? audit.distribution.filter(group => group.price !== null && !group.isTarget)
    : audit.distribution;
  return (
    <section aria-labelledby={`${id}-heading`} style={styles.panel}>
      <h2 id={`${id}-heading`} style={styles.heading}>Current prices in your selection</h2>
      <p style={styles.text}>{noun(audit.productCount, "product")} · {noun(audit.total, "selected variant")}</p>
      <p style={styles.text}>Exact target: <strong>{audit.target === null ? "Invalid price" : price(audit.target)}</strong> · No rounding · No compare-at price edit</p>
      <p style={styles.help}>Counts cover every eligible variant in your frozen selection, including unchanged variants. They are not inferred from the preview rows.</p>
      {audit.zeroMatches ? (
        <p style={styles.text}>Zero selected variants. No price matches were audited. Return to Select Products and check the filters and checkboxes.</p>
      ) : (
        <>
          <ul style={{ ...styles.text, paddingLeft: "22px" }}>
            <li>{noun(audit.already, "variant")} already at the target ({noun(audit.alreadyProductCount, "product")}).</li>
            <li>{noun(audit.different, "variant")} with a different current price ({noun(audit.differentProductCount, "product")}).</li>
            <li>{noun(audit.unreadable, "variant")} with an unreadable price ({noun(audit.unreadableProductCount, "product")}).</li>
          </ul>
          <p style={styles.help}>A product can have variants in more than one group. Unreadable prices are never treated as $0.00.</p>
          {!audit.blocked && (audit.allAlready
            ? <p style={styles.text}><strong>All {noun(audit.total, "selected variant")} are already {price(audit.target)}.</strong> No price edits are needed. This is an unchanged selection, not zero matches.</p>
            : <p style={styles.text}>{noun(audit.different, "selected variant")} will change to {price(audit.target)}; {noun(audit.already, "variant")} will remain unchanged.</p>)}
        </>
      )}
      {audit.blocked && <div role="alert" style={styles.error}>
        <p style={{ ...styles.text, marginTop: 0 }}><strong>Price audit error. No edits will be sent.</strong></p>
        <p style={styles.text}>The independent selection audit could not verify the planned edits. Resolve the discrepancies or reload and review the selection again.</p>
        <ul style={{ ...styles.text, paddingLeft: "22px" }}>
          {[...new Set(audit.discrepancies.map(item => item.code))].map(code => <li key={code}>{problems[code] || "The selected prices and planned edits do not agree."}</li>)}
        </ul>
      </div>}
      <details style={{ marginTop: "12px" }}>
        <summary style={{ cursor: "pointer", minHeight: "44px", display: "list-item", lineHeight: "44px" }}>Price distribution across selected variants</summary>
        <div role="group" aria-label="Price distribution view" style={{ display: "flex", flexWrap: "wrap", gap: "8px", margin: "8px 0" }}>
          <button type="button" aria-pressed={!differentOnly} style={styles.button} onClick={() => setDifferentOnly(false)}>All selected prices</button>
          <button type="button" aria-pressed={differentOnly} style={styles.button} onClick={() => setDifferentOnly(true)}>Different prices only</button>
        </div>
        <div tabIndex={0} style={{ maxHeight: "320px", overflow: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px" }}>
            <caption style={{ textAlign: "left", padding: "8px 0" }}>{differentOnly ? "Readable prices different from the target" : "All current prices, grouped by numeric value"}</caption>
            <thead><tr>{["Current price", "Variants", "Products", "Target comparison"].map(label => <th key={label} scope="col" style={styles.cell}>{label}</th>)}</tr></thead>
            <tbody>{groups.map(group => <tr key={group.price === null ? "unreadable" : String(group.price)}>
              <td style={styles.cell}>{price(group.price)}</td>
              <td style={styles.cell}>{count(group.count)}</td>
              <td style={styles.cell}>{count(group.productCount)}</td>
              <td style={styles.cell}>{group.price === null ? "Unreadable" : audit.target === null ? "Invalid target" : group.isTarget ? "Already at target" : "Different price"}</td>
            </tr>)}</tbody>
          </table>
        </div>
        {groups.length === 0 && <p style={styles.help}>{differentOnly ? "No readable selected prices differ from the target." : "No selected variant prices."}</p>}
        {audit.excludedCount > 0 && <p style={styles.help}>{noun(audit.excludedCount, "excluded sibling variant")} omitted from this audit and the edit scope.</p>}
      </details>
    </section>
  );
}
