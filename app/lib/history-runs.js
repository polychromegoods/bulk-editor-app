// BulkEdit is the run header. PriceHistory rows are saved detail, not a run's
// complete outcome: older runs can have truncated snapshots or cleared history.
export const STALE_PROCESSING_MS = 15 * 60 * 1000;

export function isHistoryDetailUnverified(entry) {
  return ["bulk_edit_unknown", "bulk_edit_unverified"].includes(entry.changeSource);
}

export function isHistoryDetailConfirmed(entry) {
  return entry.changeSource !== "bulk_edit_failed" && !isHistoryDetailUnverified(entry);
}

export function isHistoryRunActionable(run) {
  return Boolean(run && ["completed", "partial"].includes(run.status));
}

export function historyRunState(run, now = Date.now()) {
  const status = run?.status;
  const lastUpdated = new Date(run?.updatedAt || run?.createdAt).getTime();
  const stale = status === "processing" && Number.isFinite(lastUpdated)
    && now - lastUpdated >= STALE_PROCESSING_MS;
  if (status === "processing") {
    return {
      label: "Processing / outcome unconfirmed", tone: "warning", stale,
      guidance: stale
        ? "No status update for at least 15 minutes. The outcome is still unconfirmed; this does not mean the backend stopped. Refresh history and check the affected products in Shopify before taking any further action. Do not re-run this edit automatically."
        : "This run has not reported a final outcome. Some product changes may already be applied. Refresh history to check again; do not start the same edit again while its outcome is unconfirmed.",
    };
  }
  if (status === "completed") return {
    label: "Completed", tone: "success", stale: false,
    guidance: "The run reported completion. Saved detail may be incomplete or may have been cleared.",
  };
  if (status === "partial") return {
    label: "Partial", tone: "warning", stale: false,
    guidance: "The run reported a partial result. Check saved detail and verify affected products before making further changes.",
  };
  if (status === "needs_verification") return {
    label: "Needs verification / outcome unconfirmed", tone: "warning", stale: false,
    guidance: "Some product changes may have reached Shopify, but their outcome could not be verified. Saved targets are reviewed values, not confirmed results. Verify the affected products in Shopify before making further changes. Undo and clone are unavailable; do not re-run this edit automatically.",
  };
  if (status === "failed") return {
    label: "Failed", tone: "critical", stale: false,
    guidance: "The run reported failure. Check affected products in Shopify before trying again; failure alone does not confirm that nothing changed.",
  };
  if (status === "history_error") return {
    label: "History incomplete / outcome unconfirmed", tone: "warning", stale: false,
    guidance: "Some changes may have reached Shopify, but history could not be saved completely. Verify the affected products in Shopify. Undo and re-run are unavailable because the saved outcome is incomplete.",
  };
  return {
    label: "Outcome unconfirmed", tone: "warning", stale: false,
    guidance: "A final run status is not available. Verify the affected products in Shopify before making further changes. Undo and re-run are unavailable.",
  };
}

export function historyRunUndoError(run) {
  if (isHistoryRunActionable(run)) return null;
  return "Undo is unavailable for this run: " + historyRunState(run).label.toLowerCase()
    + ". Refresh history and verify the affected products in Shopify before making further changes.";
}
