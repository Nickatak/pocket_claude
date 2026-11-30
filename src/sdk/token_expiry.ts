/**
 * When the Claude subscription token runs out, and whether the phone
 * should be warned about it.
 *
 * In production the CLI authenticates with a `claude setup-token` token
 * passed in as CLAUDE_CODE_OAUTH_TOKEN. That token is opaque: nothing in
 * it, and nothing the SDK reports for it, says when it ends. Without a
 * date, the first sign of expiry is every prompt failing. So the date is
 * configured beside the token, as CLAUDE_TOKEN_EXPIRES_AT, and the phone
 * shows a warning before it arrives.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** How far ahead of the expiry date the phone starts warning. */
export const WARNING_WINDOW_DAYS = 30;

export interface TokenExpiry {
  state: "unknown" | "ok" | "expiring" | "expired";
  expiresAt: string | null;
  daysLeft: number | null;
}

/**
 * Read the expiry date from the environment at startup. A token without
 * a date is refused, because it would bring back the expiry that nobody
 * sees coming. Neither being set is fine: that is local development,
 * where the CLI uses the developer's own sign-in.
 */
export function readTokenExpiryConfig(env: NodeJS.ProcessEnv): Date | null {
  const token = env.CLAUDE_CODE_OAUTH_TOKEN;
  const rawDate = env.CLAUDE_TOKEN_EXPIRES_AT;

  if (token && !rawDate) {
    throw new Error("CLAUDE_TOKEN_EXPIRES_AT is required when CLAUDE_CODE_OAUTH_TOKEN is set");
  }

  if (!rawDate) return null;

  const expiresAt = new Date(rawDate);

  if (Number.isNaN(expiresAt.getTime())) {
    throw new Error(`CLAUDE_TOKEN_EXPIRES_AT is not a date: "${rawDate}"`);
  }

  return expiresAt;
}

/**
 * Where the token stands at `now`. daysLeft counts partial days as whole
 * ones, so a token ending later today has 1 day left, not 0.
 */
export function tokenExpiry(expiresAt: Date | null, now: Date): TokenExpiry {
  if (!expiresAt) {
    return { state: "unknown", expiresAt: null, daysLeft: null };
  }

  const msLeft = expiresAt.getTime() - now.getTime();
  const daysLeft = Math.ceil(msLeft / DAY_MS);

  let state: TokenExpiry["state"] = "ok";

  if (msLeft <= 0) {
    state = "expired";
  } else if (daysLeft <= WARNING_WINDOW_DAYS) {
    state = "expiring";
  }

  return { state, expiresAt: expiresAt.toISOString(), daysLeft };
}
