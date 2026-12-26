import crypto from "node:crypto";
import fs from "node:fs";
import { decryptString, encryptString } from "./crypto.js";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db.js";
import { migrate } from "./migrate.js";
import { encryptedConfigActive, ensureBucketDir, readAdminKeys, writePlaneConfig, type PlaneTenantSecret } from "./plane-config.js";
import type { Row } from "./mappers.js";
import { createLogger, runtimeEvent } from "./log.js";

const config = loadConfig();
const logger = createLogger();
const controlUrl = process.env.GATEWAYS_CONTROL_URL ?? "http://gateways:8090";
const controlToken = process.env.PLANE_CONTROL_TOKEN ?? "";

async function control(pathname: string, method = "GET"): Promise<void> {
  const headers: Record<string, string> = {};
  if (controlToken) headers["X-Plane-Token"] = controlToken;
  const response = await fetch(`${controlUrl}${pathname}`, { method, headers });
  if (!response.ok) {
    throw new Error(`gateways ${method} ${pathname} failed: ${response.status}`);
  }
}

async function sftpToken(): Promise<string> {
  const basic = Buffer.from(`${config.sftpgoAdminUser}:${config.sftpgoAdminPassword}`).toString("base64");
  const response = await fetch(`${config.sftpgoUrl}/api/v2/token`, { headers: { Authorization: `Basic ${basic}` } });
  if (!response.ok) throw new Error(`SFTPGo token failed: ${response.status}`);
  const body = (await response.json()) as { access_token?: string };
  if (!body.access_token) throw new Error("SFTPGo token missing");
  return body.access_token;
}

async function createSftpUser(input: { username: string; password: string; bucket: string; endpoint: string; accessKey: string; secretKey: string }): Promise<void> {
  const token = await sftpToken();
  const response = await fetch(`${config.sftpgoUrl}/api/v2/users`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      username: input.username,
      password: input.password,
      status: 1,
      permissions: { "/": ["*"] },
      filesystem: {
        provider: 1,
        s3config: {
          bucket: input.bucket,
          region: "us-east-1",
          access_key: input.accessKey,
          access_secret: input.secretKey,
          endpoint: input.endpoint,
          force_path_style: true,
        },
      },
    }),
  });
  if (response.status === 409) return;
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`SFTPGo user create failed: ${response.status} ${text}`);
  }
}

function fuseAvailable(): boolean {
  try {
    fs.accessSync("/dev/fuse");
    return true;
  } catch {
    return false;
  }
}

async function importExisting(db: Awaited<ReturnType<typeof openDatabase>>): Promise<void> {
  const tenantsFile = `${config.secretsDir}/tenants.json`;
  if (!fs.existsSync(tenantsFile)) return;
  const parsed = JSON.parse(fs.readFileSync(tenantsFile, "utf8")) as Record<string, { access_key?: string; secret_key?: string; buckets?: string[] }>;
  const cabinet = await db.query<Row>(`SELECT id, slug FROM tenants`);
  const now = new Date().toISOString();
  for (const tenant of cabinet) {
    const slug = String(tenant.slug);
    const secret = parsed[slug];
    if (!secret?.access_key || !secret.secret_key) continue;
    const existing = await db.query<Row>(`SELECT tenant_id FROM plane_tenants WHERE tenant_id = $1`, [String(tenant.id)]);
    if (existing[0]) continue;
        const bucket = secret.buckets?.[0] ?? `${slug}-plain`;
        const used = await db.query<Row>(`SELECT COALESCE(MAX(gateway_port), 8079) AS max FROM plane_tenants`);
        const port = slug === config.tenantSlug ? 8080 : Math.max(Number(used[0]?.max ?? 8079) + 1, 8081);
    await db.query(
      `INSERT INTO plane_tenants (
        tenant_id, slug, status, gateway_port, gateway_endpoint, default_bucket, access_key, secret_cipher, last_error, created_at, updated_at
      ) VALUES ($1,$2,'pending',$3,$4,$5,$6,$7,NULL,$8,$8)`,
      [
        String(tenant.id),
        slug,
        port,
        `http://${config.gatewaysHost}:${port}`,
        bucket,
        secret.access_key,
        encryptString(config.encryptionKey, secret.secret_key),
        now,
      ],
    );
    const buckets = secret.buckets?.length ? secret.buckets : [bucket];
    for (const name of buckets) {
      await db.query(
        `INSERT INTO plane_buckets (id, tenant_id, name, status, last_error, created_at)
         VALUES ($1,$2,$3,'pending',NULL,$4)
         ON CONFLICT (tenant_id, name) DO NOTHING`,
        [crypto.randomUUID(), String(tenant.id), name, now],
      );
    }
  }
}

async function apply(db: Awaited<ReturnType<typeof openDatabase>>): Promise<void> {
  if (encryptedConfigActive(process.env, process.env.STORAGEFLOW_ENCRYPTED_MOUNT ?? "/encrypted")) {
    throw new Error("encrypted config is active; refusing to rewrite plaintext tenants.json");
  }
  const admin = readAdminKeys(config.secretsDir);
  if (!admin.accessKey || !admin.secretKey) throw new Error("admin keys are missing from tenants.json");

  const tenants = await db.query<Row>(
    `SELECT p.*, t.name FROM plane_tenants p JOIN tenants t ON t.id = p.tenant_id ORDER BY p.slug`,
  );
  const secrets: PlaneTenantSecret[] = [];
  for (const tenant of tenants) {
    const buckets = await db.query<Row>(`SELECT name FROM plane_buckets WHERE tenant_id = $1 ORDER BY name`, [String(tenant.tenant_id)]);
    const names = buckets.map((row) => String(row.name));
    if (!tenant.secret_cipher || !tenant.access_key) throw new Error(`tenant ${tenant.slug} is missing keys`);
    secrets.push({
      slug: String(tenant.slug),
      accessKey: String(tenant.access_key),
      secretKey: decryptString(config.encryptionKey, String(tenant.secret_cipher)),
      buckets: names.length ? names : [String(tenant.default_bucket ?? `${tenant.slug}-plain`)],
      sftpgoUser: String(tenant.slug),
    });
    ensureBucketDir(config.backendDir, String(tenant.slug));
  }
  writePlaneConfig(config.secretsDir, {
    adminAccessKey: admin.accessKey,
    adminSecretKey: admin.secretKey,
    tenants: secrets,
  });
  await control("/reload", "POST");

  const now = new Date().toISOString();
  for (const tenant of tenants) {
    await db.query(`UPDATE plane_tenants SET status = 'ready', last_error = NULL, updated_at = $2 WHERE tenant_id = $1`, [String(tenant.tenant_id), now]);
    await db.query(`UPDATE plane_buckets SET status = 'ready', last_error = NULL WHERE tenant_id = $1`, [String(tenant.tenant_id)]);
  }

  const pendingSftp = await db.query<Row>(`SELECT s.*, p.gateway_endpoint, p.access_key, p.secret_cipher FROM plane_sftp_users s JOIN plane_tenants p ON p.tenant_id = s.tenant_id WHERE s.status = 'pending'`);
  for (const user of pendingSftp) {
    try {
      if (!user.password_cipher || !user.secret_cipher || !user.access_key || !user.gateway_endpoint) {
        throw new Error("SFTP user is missing credentials");
      }
      await createSftpUser({
        username: String(user.username),
        password: decryptString(config.encryptionKey, String(user.password_cipher)),
        bucket: String(user.bucket),
        endpoint: String(user.gateway_endpoint),
        accessKey: String(user.access_key),
        secretKey: decryptString(config.encryptionKey, String(user.secret_cipher)),
      });
      await db.query(`UPDATE plane_sftp_users SET status = 'ready', password_cipher = NULL, last_error = NULL WHERE id = $1`, [String(user.id)]);
    } catch (error) {
      const message = error instanceof Error ? error.message : "SFTP create failed";
      await db.query(`UPDATE plane_sftp_users SET status = 'error', last_error = $2 WHERE id = $1`, [String(user.id), message]);
    }
  }

  const pendingMounts = await db.query<Row>(`SELECT * FROM plane_mounts WHERE status = 'pending'`);
  for (const mount of pendingMounts) {
    if (!fuseAvailable()) {
      await db.query(`UPDATE plane_mounts SET status = 'unavailable', last_error = $2 WHERE id = $1`, [String(mount.id), "FUSE is not available on this host"]);
      continue;
    }
    await control(`/mounts/${encodeURIComponent(String(mount.name))}`, "POST");
    await db.query(`UPDATE plane_mounts SET status = 'ready', last_error = NULL WHERE id = $1`, [String(mount.id)]);
  }
}

async function loop(): Promise<void> {
  if (!config.databaseUrl) throw new Error("DATABASE_URL is not set");
  const db = await openDatabase(config.databaseUrl);
  await migrate(db);
  logger.write(runtimeEvent(config, new Date(), "plane.reconcile", "success", "Reconciler started"));
  for (;;) {
    try {
      await importExisting(db);
      const pending = await db.query<Row>(
        `SELECT 1 FROM plane_tenants WHERE status = 'pending'
         UNION ALL SELECT 1 FROM plane_buckets WHERE status = 'pending'
         UNION ALL SELECT 1 FROM plane_sftp_users WHERE status = 'pending'
         UNION ALL SELECT 1 FROM plane_mounts WHERE status = 'pending'
         LIMIT 1`,
      );
      if (pending[0]) await apply(db);
    } catch (error) {
      const message = error instanceof Error ? error.message : "reconcile failed";
        logger.write(runtimeEvent(config, new Date(), "plane.reconcile", "failure", message));
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

await loop();
