import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import eveChannelDefault from "../agent/channels/eve";

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

function makePreviewVercelOidcToken(projectId: string) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "k1" }));
  const payload = b64url(
    JSON.stringify({
      iss: "https://oidc.vercel.com",
      aud: "https://vercel.com/test-team",
      sub: "owner:test-team:project:paper-desk:environment:preview",
      project_id: projectId,
      environment: "preview",
      iat: now - 10,
      exp: now + 300,
    }),
  );
  const sig = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(privateKey).toString("base64url");
  return { token: `${header}.${payload}.${sig}`, jwk };
}

test("F7: eve channel rejects a preview Vercel OIDC token for the same project on production", async () => {
  const projectId = "prj_test_same_project";
  const { token, jwk } = makePreviewVercelOidcToken(projectId);
  const sessionRoute = eveChannelDefault.routes.find((r) => r.method === "POST" && r.path === "/eve/v1/session");
  assert.ok(sessionRoute, "expected POST /eve/v1/session route");

  const origFetch = globalThis.fetch;
  const origEnv = {
    VERCEL_ENV: process.env.VERCEL_ENV,
    VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
    VERCEL_PROJECT_ID: process.env.VERCEL_PROJECT_ID,
    EVE_DEV: process.env.EVE_DEV,
  };
  let oidcDiscoveryCalled = false;
  process.env.VERCEL_ENV = "production";
  delete process.env.VERCEL_TARGET_ENV;
  process.env.VERCEL_PROJECT_ID = projectId;
  delete process.env.EVE_DEV;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://oidc.vercel.com/.well-known/openid-configuration") {
      oidcDiscoveryCalled = true;
      return new Response(
        JSON.stringify({ issuer: "https://oidc.vercel.com", jwks_uri: "https://oidc.vercel.com/.well-known/jwks" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "https://oidc.vercel.com/.well-known/jwks") {
      return new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`unexpected fetch to ${url}`);
  }) as typeof fetch;

  try {
    const req = new Request("https://paper-desk.example/eve/v1/session", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ message: "hello" }),
    });
    const res = await sessionRoute.handler(req, { params: {} } as never);
    assert.ok(res instanceof Response, "expected HTTP Response");
    assert.equal(res.status, 401, `expected 401 on production for preview OIDC token, got ${res.status}`);
    const body = (await res.json()) as { code?: string };
    assert.equal(body.code, "eve_production_auth_not_configured");
    assert.equal(oidcDiscoveryCalled, false, "production eve channel should not authenticate Vercel OIDC tokens");
  } finally {
    globalThis.fetch = origFetch;
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("F7: the eve channel still admits a loopback caller in local dev, for local evals", async () => {
  const infoRoute = eveChannelDefault.routes.find((r) => r.method === "GET" && r.path === "/eve/v1/info");
  assert.ok(infoRoute);
  const origEnv = { VERCEL_ENV: process.env.VERCEL_ENV, EVE_DEV: process.env.EVE_DEV };
  delete process.env.VERCEL_ENV;
  process.env.EVE_DEV = "1";
  try {
    const res = await infoRoute.handler(new Request("http://127.0.0.1:2000/eve/v1/info"), { params: {} } as never);
    assert.ok(res instanceof Response, "expected HTTP Response");
    assert.notEqual(res.status, 401);
    assert.notEqual(res.status, 403);
  } finally {
    if (origEnv.VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = origEnv.VERCEL_ENV;
    if (origEnv.EVE_DEV === undefined) delete process.env.EVE_DEV;
    else process.env.EVE_DEV = origEnv.EVE_DEV;
  }
});
