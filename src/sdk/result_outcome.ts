/**
 * What an SDK `result` event means for the assistant message: a reply, or
 * an error.
 *
 * `subtype` alone is not enough to tell. A failed API call (a missing model,
 * a rejected request) still arrives as `subtype: "success"`, with the CLI's
 * description of the failure as `result` and `is_error: true` beside it.
 * Trusting the subtype would store those as ordinary replies. The error text is
 * kept word for word, so the phone shows what went wrong, and the fields
 * that say why are appended for troubleshooting later.
 *
 * Kept apart from ManagedQuery, which imports the SDK and the database, so
 * it can be tested on its own.
 */

/** The fields of the SDK's result event this decision reads. */
export interface ResultEvent {
  subtype?: string;
  result?: string;
  errors?: string[];
  is_error?: boolean;
  api_error_status?: number | null;
  terminal_reason?: string;
}

export type ResultOutcome =
  | { status: "success"; text: string }
  | { status: "error"; error: string };

export function resultOutcome(event: ResultEvent): ResultOutcome {
  const failed = event.subtype !== "success" || event.is_error === true;

  if (!failed) {
    return { status: "success", text: event.result ?? "" };
  }

  return { status: "error", error: `${errorMessage(event)} ${diagnostics(event)}` };
}

/**
 * The SDK's own words for the failure: its `errors` list when it gives one
 * (non-success subtypes), otherwise the result text (API errors).
 */
function errorMessage(event: ResultEvent): string {
  const listed = (event.errors ?? []).join("; ").trim();

  if (listed) return listed;

  const text = (event.result ?? "").trim();

  if (text) return text;

  return "no error message";
}

/**
 * The fields that say what kind of failure this was. The subtype always
 * leads, so even an error with no message says what the SDK reported.
 */
function diagnostics(event: ResultEvent): string {
  const fields = [`subtype=${event.subtype ?? "unknown"}`];

  if (event.api_error_status !== undefined && event.api_error_status !== null) {
    fields.push(`api_error_status=${event.api_error_status}`);
  }

  if (event.terminal_reason) {
    fields.push(`terminal_reason=${event.terminal_reason}`);
  }

  return `[${fields.join(", ")}]`;
}
