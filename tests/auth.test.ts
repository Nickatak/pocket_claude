/**
 * Tests for the OAuth token refresh in src/sdk/auth.ts.
 *
 * Every prompt calls getAccessToken() first, and the SDK's CLI then
 * reads the credentials file that call leaves behind. If the refresh
 * decision or the file rewrite is wrong, every prompt fails with an
 * authentication error some hours later, with nothing pointing here.
 *
 * No network and no real credentials: HOME points at a temp directory
 * for the whole file, and the token endpoint is a hand-written fake
 * installed in place of global fetch.
 */

import { describe, it, before, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

type AuthModule = typeof import("../src/sdk/auth");

interface CredentialsFile {
  claudeAiOauth: Record<string, unknown>;
  [key: string]: unknown;
}

interface RecordedRequest {
  url: string;
  method: string;
  form: URLSearchParams;
}

const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const ONE_HOUR_MS = 60 * 60 * 1000;
const THIRTY_SECONDS_MS = 30 * 1000;
const EIGHT_HOURS_S = 8 * 60 * 60;

/**
 * Stands in for Anthropic's token endpoint. Records each request so a
 * test can assert on what was sent and how many times, and answers
 * with whatever the test set up.
 *
 * holdResponses() keeps a request in flight until releaseResponses(),
 * which is what lets a test put two callers inside one refresh.
 */
class FakeTokenEndpoint {
  readonly requests: RecordedRequest[] = [];
  private status = 500;
  private body: unknown = { error: "FakeTokenEndpoint: no response was set up" };
  private gate: Promise<void> = Promise.resolve();
  private openGate: () => void = () => {};

  respondWith(status: number, body: unknown): void {
    this.status = status;
    this.body = body;
  }

  holdResponses(): void {
    this.gate = new Promise((resolve) => {
      this.openGate = resolve;
    });
  }

  releaseResponses(): void {
    this.openGate();
  }

  readonly fetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    this.requests.push({
      url: String(input),
      method: init?.method ?? "GET",
      form: new URLSearchParams(String(init?.body ?? "")),
    });

    await this.gate;

    return new Response(JSON.stringify(this.body), { status: this.status });
  };
}

const realFetch = globalThis.fetch;
const realHome = process.env.HOME;

let tempHome: string;
let credentialsPath: string;
let getAccessToken: AuthModule["getAccessToken"];
let endpoint: FakeTokenEndpoint;

/**
 * Writes a credentials file whose access token expires `msFromNow`
 * from now. The extra fields (inside the OAuth section and beside it)
 * are there so a test can check that a rewrite keeps them.
 */
function writeCredentialsExpiringIn(msFromNow: number): void {
  const credentials: CredentialsFile = {
    claudeAiOauth: {
      accessToken: "stored-access-token",
      refreshToken: "stored-refresh-token",
      expiresAt: Date.now() + msFromNow,
      scopes: ["user:inference"],
      subscriptionType: "max",
    },
    unrelatedSection: { kept: true },
  };

  writeFileSync(credentialsPath, JSON.stringify(credentials, null, 2));
}

function readCredentialsText(): string {
  return readFileSync(credentialsPath, "utf-8");
}

function readCredentials(): CredentialsFile {
  return JSON.parse(readCredentialsText()) as CredentialsFile;
}

before(async () => {
  tempHome = mkdtempSync(join(tmpdir(), "pocket-claude-auth-test-"));
  mkdirSync(join(tempHome, ".claude"));
  credentialsPath = join(tempHome, ".claude", ".credentials.json");
  process.env.HOME = tempHome;

  // auth.ts works out the credentials path from the home directory when
  // it is first loaded, so it is loaded only now that HOME is the temp
  // directory. A static import at the top of the file would bind it to
  // the real home directory.
  const auth: AuthModule = await import("../src/sdk/auth");

  getAccessToken = auth.getAccessToken;
});

beforeEach(() => {
  endpoint = new FakeTokenEndpoint();
  globalThis.fetch = endpoint.fetch as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

after(() => {
  process.env.HOME = realHome;
  rmSync(tempHome, { recursive: true, force: true });
});

describe("getAccessToken", () => {
  it("returns the stored token without an HTTP request when expiry is more than 60 seconds away", async () => {
    writeCredentialsExpiringIn(ONE_HOUR_MS);

    const token = await getAccessToken();

    assert.equal(token, "stored-access-token");
    assert.equal(endpoint.requests.length, 0);
  });

  it("refreshes a token that expires within 60 seconds and rewrites the file, keeping its other fields", async () => {
    writeCredentialsExpiringIn(THIRTY_SECONDS_MS);

    endpoint.respondWith(200, {
      access_token: "new-access-token",
      refresh_token: "new-refresh-token",
      expires_in: EIGHT_HOURS_S,
    });

    const earliestCallTime = Date.now();
    const token = await getAccessToken();
    const latestCallTime = Date.now();

    assert.equal(token, "new-access-token");

    assert.equal(endpoint.requests.length, 1);

    const request = endpoint.requests[0];

    assert.equal(request.url, TOKEN_URL);
    assert.equal(request.method, "POST");
    assert.equal(request.form.get("grant_type"), "refresh_token");
    assert.equal(request.form.get("refresh_token"), "stored-refresh-token");

    const written = readCredentials();
    const writtenExpiry = written.claudeAiOauth.expiresAt as number;

    assert.equal(written.claudeAiOauth.accessToken, "new-access-token");
    assert.equal(written.claudeAiOauth.refreshToken, "new-refresh-token");
    assert.ok(writtenExpiry >= earliestCallTime + EIGHT_HOURS_S * 1000);
    assert.ok(writtenExpiry <= latestCallTime + EIGHT_HOURS_S * 1000);

    assert.deepEqual(written.claudeAiOauth.scopes, ["user:inference"]);
    assert.equal(written.claudeAiOauth.subscriptionType, "max");
    assert.deepEqual(written.unrelatedSection, { kept: true });
  });

  it("keeps the stored refresh token when the response does not carry a new one", async () => {
    writeCredentialsExpiringIn(THIRTY_SECONDS_MS);

    endpoint.respondWith(200, {
      access_token: "new-access-token",
      expires_in: EIGHT_HOURS_S,
    });

    await getAccessToken();

    const written = readCredentials();

    assert.equal(written.claudeAiOauth.accessToken, "new-access-token");
    assert.equal(written.claudeAiOauth.refreshToken, "stored-refresh-token");
  });

  it("makes one HTTP request when two callers need a refresh at the same time, and gives both the new token", async () => {
    writeCredentialsExpiringIn(THIRTY_SECONDS_MS);

    endpoint.respondWith(200, {
      access_token: "new-access-token",
      refresh_token: "new-refresh-token",
      expires_in: EIGHT_HOURS_S,
    });

    endpoint.holdResponses();

    const firstCaller = getAccessToken();
    const secondCaller = getAccessToken();

    endpoint.releaseResponses();

    const tokens = await Promise.all([firstCaller, secondCaller]);

    assert.deepEqual(tokens, ["new-access-token", "new-access-token"]);
    assert.equal(endpoint.requests.length, 1);
  });

  it("fails with the HTTP status when the refresh is rejected, leaves the file as it was, and tries again on the next call", async () => {
    writeCredentialsExpiringIn(THIRTY_SECONDS_MS);

    const fileBefore = readCredentialsText();

    endpoint.respondWith(400, { error: "invalid_grant" });

    await assert.rejects(getAccessToken(), /400/);

    assert.equal(readCredentialsText(), fileBefore);
    assert.equal(endpoint.requests.length, 1);

    endpoint.respondWith(200, {
      access_token: "new-access-token",
      refresh_token: "new-refresh-token",
      expires_in: EIGHT_HOURS_S,
    });

    const token = await getAccessToken();

    assert.equal(token, "new-access-token");
    assert.equal(endpoint.requests.length, 2);
  });

  it("fails with an error naming claudeAiOauth when the file has no such section", async () => {
    writeFileSync(credentialsPath, JSON.stringify({ unrelatedSection: { kept: true } }));

    await assert.rejects(getAccessToken(), /claudeAiOauth/);

    assert.equal(endpoint.requests.length, 0);
  });
});
