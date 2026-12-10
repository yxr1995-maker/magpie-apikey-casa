import test from "node:test";
import assert from "node:assert/strict";
import { ApikeyCasaAuthPlugin, PROVIDER_ID } from "../index.mjs";
import { unwrapEnvelope } from "../lib/api.mjs";

function makeJsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("unwrapEnvelope unwraps Sub2API code=0 envelope and throws on non-zero", () => {
  assert.deepEqual(unwrapEnvelope({ code: 0, message: "ok", data: { reward: 0.5 } }), { reward: 0.5 });
  assert.throws(
    () => unwrapEnvelope({ code: 40001, message: "今日已签到" }, 400),
    /今日已签到/,
  );
});

test("auth.checkin claims reward when not checked in and returns done when already checked in", async () => {
  const originalFetch = globalThis.fetch;
  let checkedIn = false;

  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/api/v1/redeem/checkin") && init?.method === "GET") {
      return makeJsonResponse({ code: 0, data: { checked_in: checkedIn, reward: 1.5 } });
    }
    if (String(url).endsWith("/api/v1/redeem/checkin") && init?.method === "POST") {
      checkedIn = true;
      return makeJsonResponse({ code: 0, data: { checked_in: true, reward: 1.5 } });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  try {
    const plugin = await ApikeyCasaAuthPlugin({ client: {}, magpie: { cardActions: true } });
    const getAuth = async () => ({
      type: "oauth",
      access: "jwt-access",
      refresh: "jwt-refresh",
      autoCheckin: true,
    });

    const first = await plugin.auth.checkin(getAuth);
    assert.equal(first.outcome, "claimed");
    assert.equal(first.credit, 1.5);

    const second = await plugin.auth.checkin(getAuth);
    assert.equal(second.outcome, "done");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("auth.checkin respects per-account pause and API-key ineligibility", async () => {
  const plugin = await ApikeyCasaAuthPlugin({ client: {}, magpie: { cardActions: true } });

  const paused = await plugin.auth.checkin(async () => ({
    type: "oauth",
    access: "jwt-access",
    autoCheckin: false,
  }));
  assert.equal(paused.outcome, "inactive");

  const apiOnly = await plugin.auth.checkin(async () => ({
    type: "api",
    key: "sk-test",
  }));
  assert.equal(apiOnly.outcome, "ineligible");
});

test("auth.checkin auto-refreshes expired JWT on 401 and persists updated tokens", async () => {
  const originalFetch = globalThis.fetch;
  let savedBody = null;
  let getCalls = 0;

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith("/api/v1/redeem/checkin") && init?.method === "GET") {
      getCalls += 1;
      if (getCalls === 1) {
        return makeJsonResponse({ code: 401, message: "token expired" }, 401);
      }
      assert.equal(init.headers.Authorization, "Bearer new-access");
      return makeJsonResponse({ code: 0, data: { checked_in: false, reward: 2 } });
    }
    if (u.endsWith("/api/v1/auth/refresh")) {
      return makeJsonResponse({
        code: 0,
        data: { access_token: "new-access", refresh_token: "new-refresh", expires_in: 7200 },
      });
    }
    if (u.endsWith("/api/v1/redeem/checkin") && init?.method === "POST") {
      assert.equal(init.headers.Authorization, "Bearer new-access");
      return makeJsonResponse({ code: 0, data: { checked_in: true, reward: 2 } });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  try {
    const client = {
      auth: {
        async set({ path, body }) {
          assert.equal(path.id, PROVIDER_ID);
          savedBody = body;
        },
      },
    };
    const plugin = await ApikeyCasaAuthPlugin({ client, magpie: { cardActions: true } });
    const res = await plugin.auth.checkin(async () => ({
      type: "oauth",
      access: "old-access",
      refresh: "old-refresh",
      autoCheckin: true,
    }));

    assert.equal(res.outcome, "claimed");
    assert.equal(res.credit, 2);
    assert.equal(savedBody.access, "new-access");
    assert.equal(savedBody.refresh, "new-refresh");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("auth.usage returns balance, checkin status, and card actions; toggle-auto-checkin updates account", async () => {
  const originalFetch = globalThis.fetch;
  let currentAuth = {
    type: "oauth",
    access: "jwt-access",
    refresh: "jwt-refresh",
    autoCheckin: true,
  };

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/api/v1/auth/me")) {
      return makeJsonResponse({
        code: 0,
        data: { id: 42, email: "demo@example.com", balance: 12.34 },
      });
    }
    if (u.endsWith("/api/v1/redeem/checkin")) {
      return makeJsonResponse({
        code: 0,
        data: { checked_in: false, reward: 0.8 },
      });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  try {
    const client = {
      auth: {
        async set({ body }) {
          currentAuth = body;
        },
      },
    };
    const plugin = await ApikeyCasaAuthPlugin({ client, magpie: { cardActions: true } });
    const usage = await plugin.auth.usage(async () => currentAuth);

    assert.equal(usage.user, "demo@example.com");
    assert.equal(usage.balance, "$12.34");
    assert.equal(usage.windows[0].balance, 12.34);
    assert.ok(usage.actions.some((a) => a.id === "checkin-now"));
    assert.ok(usage.actions.some((a) => a.id === "toggle-auto-checkin"));

    await plugin.auth.action(async () => currentAuth, null, { id: "toggle-auto-checkin" });
    assert.equal(currentAuth.autoCheckin, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("provider.models keeps capabilities.output.text = true for all fetched models", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.equal(String(url), "https://apikey.casa/v1/models");
    return makeJsonResponse({
      data: [{ id: "claude-opus-4-6" }, { id: "gpt-5.4" }],
    });
  };

  try {
    const plugin = await ApikeyCasaAuthPlugin({ client: {} });
    const models = await plugin.provider.models(
      { models: {} },
      { auth: { type: "oauth", apiKey: "sk-123" } },
    );
    assert.equal(models["claude-opus-4-6"].capabilities.output.text, true);
    assert.equal(models["gpt-5.4"].capabilities.output.text, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
