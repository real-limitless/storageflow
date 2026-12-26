import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.js";
import { createResolver } from "../src/adapters.js";
import type { AppConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { createExtractiveAnswerer, createHashEmbedder } from "../src/embed.js";
import { JobQueue } from "../src/jobs.js";
import { migrate } from "../src/migrate.js";
import type { RateLimitConfig } from "../src/rate-limit.js";
import type { Deps } from "../src/services/access.js";
import { renderRcloneConf, renderTenantsJson, writePlaneConfig } from "../src/plane-config.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const key = Buffer.from("ab".repeat(32), "hex");

function openLimits(): RateLimitConfig {
  const rule = { limit: 10_000, windowMs: 60_000 };
  return {
    enabled: true,
    signupIp: rule,
    signupAccount: rule,
    signInIp: rule,
    signInAccount: rule,
    magicIp: rule,
    magicAccount: rule,
    magicConsumeIp: rule,
    magicConsumeAccount: rule,
    mfaIp: rule,
    mfaAccount: rule,
    ticketIp: rule,
    ticketAccount: rule,
    abuseIp: rule,
    abuseAccount: rule,
    portalIp: rule,
    portalAccount: rule,
  };
}

function config(partial: Partial<AppConfig> = {}): AppConfig {
  return {
    encryptionKey: key,
    databaseUrl: "pglite:",
    hosted: {
      endpoint: "memory://hosted",
      region: "us-east-1",
      bucket: "acme-plain",
      accessKeyId: "acme-access",
      secretAccessKey: "acme-secret",
      forcePathStyle: true,
      configured: true,
    },
    hostedQuotaBytes: 5 * 1024 * 1024 * 1024,
    publicOrigin: "http://127.0.0.1:5173",
    secureCookie: false,
    scryptN: 4096,
    exposeMagicLink: true,
    allowPlanFlag: true,
    adminEmails: [],
    planeMode: "memory",
    secretsDir: "secrets",
    backendDir: "/data",
    gatewaysHost: "gateways",
    sftpgoUrl: "http://sftpgo:8080",
    sftpgoAdminUser: "admin",
    sftpgoAdminPassword: "",
    uploadTransport: "proxy",
    adapterMode: "memory",
    seedEmail: "ada@acme.test",
    seedPassword: "",
    seedName: "Ada",
    tenantSlug: "acme",
    tenantName: "Acme",
    embeddingUrl: "",
    embeddingApiKey: "",
    embeddingModel: "",
    answerUrl: "",
    answerApiKey: "",
    answerModel: "",
    rateLimit: openLimits(),
    trustedProxies: [],
    environment: "test",
    ...partial,
  };
}

class Jar {
  private cookies = new Map<string, string>();
  absorb(response: Response) {
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(";")[0] ?? "";
      const index = pair.indexOf("=");
      if (index > 0) this.cookies.set(pair.slice(0, index), pair.slice(index + 1));
    }
  }
  header(): string {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }
}

async function setup(partial: Partial<AppConfig> = {}) {
  const db = await openDatabase("pglite:");
  await migrate(db);
  const deps: Deps = {
    db,
    adapters: createResolver("memory"),
    config: config(partial),
    jobs: new JobQueue(),
    embedder: createHashEmbedder(),
    answerer: createExtractiveAnswerer(),
    now: () => new Date("2026-12-26T12:00:00Z"),
  };
  const app = createApp(deps);
  const jar = new Jar();
  async function call(method: string, pathName: string, json?: unknown, used = jar) {
    const headers = new Headers();
    const cookie = used.header();
    if (cookie) headers.set("cookie", cookie);
    let body: string | undefined;
    if (json !== undefined) {
      body = JSON.stringify(json);
      headers.set("content-type", "application/json");
    }
    const response = await app.request(pathName, { method, headers, body });
    used.absorb(response);
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : null };
  }
  return { db, deps, call, jar };
}

test("plane operator can create tenants, buckets, sftp users, and mounts", async () => {
  const { db, call } = await setup();
  const created = await call("POST", "/users", { email: "ada@acme.test", name: "Ada", password: "correct-horse" });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const team = await call("POST", "/tenants", { name: "Acme", slug: "acme" });
  assert.equal(team.status, 201, JSON.stringify(team.json));
  assert.equal(team.json.planeOperator, true);

  const deniedJar = new Jar();
  const member = await call("POST", "/users", { email: "bob@acme.test", name: "Bob", password: "correct-horse" }, deniedJar);
  assert.equal(member.status, 201);
  const bobTeam = await call("POST", "/tenants", { name: "Bob", slug: "bob" }, deniedJar);
  assert.equal(bobTeam.status, 201, JSON.stringify(bobTeam.json));
  const hidden = await call("GET", "/admin/plane/tenants", undefined, deniedJar);
  assert.equal(hidden.status, 403);

  const tenant = await call("POST", "/admin/plane/tenants", { name: "North", slug: "north" });
  assert.equal(tenant.status, 201, JSON.stringify(tenant.json));
  assert.equal(tenant.json.slug, "north");
  assert.equal(tenant.json.defaultBucket, "north-plain");
  assert.ok(tenant.json.secretKey);
  assert.equal(tenant.json.status, "ready");

  const listed = await call("GET", "/admin/plane/tenants");
  assert.equal(listed.status, 200);
  assert.equal(listed.json.length, 1);
  assert.equal(listed.json[0].secretKey, undefined);

  const bucket = await call("POST", `/admin/plane/tenants/${tenant.json.tenantId}/buckets`, { name: "north-archive" });
  assert.equal(bucket.status, 201, JSON.stringify(bucket.json));
  const sftp = await call("POST", `/admin/plane/tenants/${tenant.json.tenantId}/sftp-users`, { username: "north", bucket: "north-plain" });
  assert.equal(sftp.status, 201, JSON.stringify(sftp.json));
  assert.ok(sftp.json.password);
  const mount = await call("POST", "/admin/plane/mounts", { tenantId: tenant.json.tenantId, bucket: "north-plain", name: "north-media" });
  assert.equal(mount.status, 201, JSON.stringify(mount.json));
  const status = await call("GET", "/admin/plane/status");
  assert.equal(status.json.tenants, 1);
  assert.equal(status.json.buckets, 2);
  await db.close();
});

test("a team owner who is not a plane operator cannot create plane tenants", async () => {
  const { db, call } = await setup({ seedEmail: "ada@acme.test" });
  await call("POST", "/users", { email: "owner@acme.test", name: "Owner", password: "correct-horse" });
  await call("POST", "/tenants", { name: "Owner", slug: "owner" });
  const denied = await call("POST", "/admin/plane/tenants", { name: "North", slug: "north" });
  assert.equal(denied.status, 403);
  await db.close();
});

test("hosted drawers bind to the active team gateway when a plane tenant exists", async () => {
  const { db, call } = await setup();
  await call("POST", "/users", { email: "ada@acme.test", name: "Ada", password: "correct-horse" });
  await call("POST", "/tenants", { name: "Acme", slug: "acme" });
  const tenant = await call("POST", "/admin/plane/tenants", { name: "North", slug: "north" });
  assert.equal(tenant.status, 201, JSON.stringify(tenant.json));
  await call("POST", "/sessions/tenant", { tenantId: tenant.json.tenantId });
  const project = await call("POST", "/projects", { name: "Work", kind: "work" });
  assert.equal(project.status, 201, JSON.stringify(project.json));
  const drawer = await call("POST", `/projects/${project.json.id}/drawers`, { name: "Files", mode: "hosted" });
  assert.equal(drawer.status, 201, JSON.stringify(drawer.json));
  assert.equal(drawer.json.bucket, "north-plain");
  await db.close();
});

test("plane config writer is idempotent and keeps admin keys", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-plane-"));
  const input = {
    adminAccessKey: "admin-access",
    adminSecretKey: "admin-secret",
    tenants: [
      { slug: "acme", accessKey: "acme-access", secretKey: "acme-secret", buckets: ["acme-plain"], sftpgoUser: "acme" },
      { slug: "north", accessKey: "north-access", secretKey: "north-secret", buckets: ["north-plain"], sftpgoUser: "north" },
    ],
  };
  writePlaneConfig(dir, input);
  const firstTenants = fs.readFileSync(path.join(dir, "tenants.json"), "utf8");
  const firstRclone = fs.readFileSync(path.join(dir, "rclone.json"), "utf8");
  writePlaneConfig(dir, input);
  assert.equal(fs.readFileSync(path.join(dir, "tenants.json"), "utf8"), firstTenants);
  assert.equal(fs.readFileSync(path.join(dir, "rclone.json"), "utf8"), firstRclone);
  assert.match(renderTenantsJson(input), /"admin-access"/);
  assert.match(renderRcloneConf(input.tenants), /\[gateway-north\]/);
  assert.match(renderRcloneConf(input.tenants), /north-plain=north-plain:/);
});
