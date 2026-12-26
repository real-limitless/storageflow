import crypto from "node:crypto";
import type {
  IssuedPlaneSftpUser,
  IssuedPlaneTenant,
  PlaneBucket,
  PlaneMount,
  PlaneSftpUser,
  PlaneStatus,
  PlaneStatusView,
  PlaneTenant,
} from "@storageflow/domain";
import type { ObjectBinding } from "@storageflow/storage";
import { decryptString, encryptString, slugify } from "../crypto.js";
import { HttpError, asIso } from "../http.js";
import type { Row } from "../mappers.js";
import { insertTransferSettings } from "./account.js";
import { recordAudit, type Deps } from "./access.js";

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const USERNAME = /^[a-z0-9][a-z0-9._-]{1,62}$/;

export function isPlaneOperator(deps: Deps, email: string): boolean {
  const normalized = email.trim().toLowerCase();
  if (deps.config.seedEmail && normalized === deps.config.seedEmail.trim().toLowerCase()) return true;
  return deps.config.adminEmails.includes(normalized);
}

export function requirePlaneOperator(deps: Deps, email: string, scopes?: readonly string[]): void {
  if (scopes) throw new HttpError(403, "forbidden", "API keys cannot administer the plane");
  if (!isPlaneOperator(deps, email)) throw new HttpError(403, "forbidden", "Only a plane operator can do that");
}

function statusOf(value: unknown): PlaneStatus {
  const status = String(value ?? "pending");
  if (status === "ready" || status === "error" || status === "unavailable") return status;
  return "pending";
}

function mapTenant(row: Row): PlaneTenant {
  return {
    tenantId: String(row.tenant_id),
    slug: String(row.slug),
    name: String(row.name ?? row.slug),
    status: statusOf(row.status),
    gatewayEndpoint: row.gateway_endpoint ? String(row.gateway_endpoint) : null,
    defaultBucket: row.default_bucket ? String(row.default_bucket) : null,
    accessKey: row.access_key ? String(row.access_key) : null,
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: asIso(row.created_at) ?? new Date(0).toISOString(),
  };
}

function mapBucket(row: Row): PlaneBucket {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    name: String(row.name),
    status: statusOf(row.status),
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: asIso(row.created_at) ?? new Date(0).toISOString(),
  };
}

function mapSftp(row: Row): PlaneSftpUser {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    username: String(row.username),
    bucket: String(row.bucket),
    status: statusOf(row.status),
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: asIso(row.created_at) ?? new Date(0).toISOString(),
  };
}

function mapMount(row: Row): PlaneMount {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    bucket: String(row.bucket),
    name: String(row.name),
    status: statusOf(row.status),
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: asIso(row.created_at) ?? new Date(0).toISOString(),
  };
}

function newAccessKey(): string {
  return `sf${crypto.randomBytes(8).toString("hex")}`;
}

function newSecret(): string {
  return crypto.randomBytes(20).toString("hex");
}

function newPassword(): string {
  return crypto.randomBytes(12).toString("base64url");
}

async function tenantRow(deps: Deps, tenantId: string): Promise<Row> {
  const rows = await deps.db.query<Row>(
    `SELECT p.*, t.name
     FROM plane_tenants p
     JOIN tenants t ON t.id = p.tenant_id
     WHERE p.tenant_id = $1`,
    [tenantId],
  );
  if (!rows[0]) throw new HttpError(404, "not_found", "Plane tenant not found");
  return rows[0];
}

async function nextPort(deps: Deps, slug: string): Promise<number> {
  if (slug === deps.config.tenantSlug) return 8080;
  const rows = await deps.db.query<Row>(`SELECT COALESCE(MAX(gateway_port), 8080) AS max FROM plane_tenants`);
  const max = Number(rows[0]?.max ?? 8080);
  return Math.max(max + 1, 8081);
}

function endpointFor(deps: Deps, port: number): string {
  if (deps.config.planeMode === "memory") return deps.config.hosted.endpoint;
  return `http://${deps.config.gatewaysHost}:${port}`;
}

async function markReadyIfMemory(deps: Deps, table: string, idColumn: string, id: string): Promise<void> {
  if (deps.config.planeMode !== "memory") return;
  await deps.db.query(`UPDATE ${table} SET status = 'ready', last_error = NULL WHERE ${idColumn} = $1`, [id]);
}

export async function hostedBindingForTenant(deps: Deps, tenantId: string, prefix: string): Promise<ObjectBinding> {
  const rows = await deps.db.query<Row>(`SELECT * FROM plane_tenants WHERE tenant_id = $1`, [tenantId]);
  const row = rows[0];
  if (row?.gateway_endpoint && row.default_bucket && row.access_key && row.secret_cipher) {
    return {
      kind: "hosted",
      endpoint: String(row.gateway_endpoint),
      region: deps.config.hosted.region,
      bucket: String(row.default_bucket),
      prefix,
      forcePathStyle: true,
      accessKeyId: String(row.access_key),
      secretAccessKey: decryptString(deps.config.encryptionKey, String(row.secret_cipher)),
    };
  }
  const hosted = deps.config.hosted;
  return {
    kind: "hosted",
    endpoint: hosted.endpoint,
    region: hosted.region,
    bucket: hosted.bucket,
    prefix,
    forcePathStyle: hosted.forcePathStyle,
    accessKeyId: hosted.accessKeyId,
    secretAccessKey: hosted.secretAccessKey,
  };
}

export async function listPlaneTenants(deps: Deps, email: string, scopes?: readonly string[]): Promise<PlaneTenant[]> {
  requirePlaneOperator(deps, email, scopes);
  const rows = await deps.db.query<Row>(
    `SELECT p.*, t.name
     FROM plane_tenants p
     JOIN tenants t ON t.id = p.tenant_id
     ORDER BY t.name ASC, p.slug ASC`,
  );
  return rows.map(mapTenant);
}

export async function createPlaneTenant(
  deps: Deps,
  actor: { userId: string; email: string; scopes?: readonly string[] },
  body: Record<string, unknown>,
): Promise<IssuedPlaneTenant> {
  requirePlaneOperator(deps, actor.email, actor.scopes);
  const name = String(body.name ?? "").trim();
  if (!name) throw new HttpError(400, "invalid", "name is required");
  const slug = slugify(String(body.slug ?? name));
  if (!SLUG.test(slug) || slug === "admin") throw new HttpError(400, "invalid", "slug must be a short tenant name");
  const existing = await deps.db.query<Row>(`SELECT id FROM tenants WHERE slug = $1`, [slug]);
  const now = deps.now().toISOString();
  let tenantId = existing[0] ? String(existing[0].id) : crypto.randomUUID();
  if (!existing[0]) {
    await deps.db.query(`INSERT INTO tenants (id, slug, name, created_at) VALUES ($1,$2,$3,$4)`, [tenantId, slug, name, now]);
    await insertTransferSettings(deps, tenantId);
  }
  const already = await deps.db.query<Row>(`SELECT tenant_id FROM plane_tenants WHERE tenant_id = $1 OR slug = $2`, [tenantId, slug]);
  if (already[0]) throw new HttpError(409, "conflict", "That plane tenant already exists");
  await deps.db.query(
    `INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1,$2,'owner') ON CONFLICT DO NOTHING`,
    [tenantId, actor.userId],
  );
  const accessKey = newAccessKey();
  const secretKey = newSecret();
  const port = await nextPort(deps, slug);
  const bucket = `${slug}-plain`;
  const status = deps.config.planeMode === "memory" ? "ready" : "pending";
  await deps.db.query(
    `INSERT INTO plane_tenants (
      tenant_id, slug, status, gateway_port, gateway_endpoint, default_bucket, access_key, secret_cipher, last_error, created_at, updated_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL,$9,$9)`,
    [tenantId, slug, status, port, endpointFor(deps, port), bucket, accessKey, encryptString(deps.config.encryptionKey, secretKey), now],
  );
  await deps.db.query(
    `INSERT INTO plane_buckets (id, tenant_id, name, status, last_error, created_at) VALUES ($1,$2,$3,$4,NULL,$5)`,
    [crypto.randomUUID(), tenantId, bucket, status, now],
  );
  await recordAudit(deps, {
    tenantId,
    actorUserId: actor.userId,
    action: "plane.tenant.create",
    targetType: "tenant",
    targetId: tenantId,
    detail: { slug, bucket },
  });
  return { ...mapTenant(await tenantRow(deps, tenantId)), secretKey };
}

export async function listPlaneBuckets(deps: Deps, email: string, tenantId: string, scopes?: readonly string[]): Promise<PlaneBucket[]> {
  requirePlaneOperator(deps, email, scopes);
  await tenantRow(deps, tenantId);
  const rows = await deps.db.query<Row>(`SELECT * FROM plane_buckets WHERE tenant_id = $1 ORDER BY name ASC`, [tenantId]);
  return rows.map(mapBucket);
}

export async function createPlaneBucket(
  deps: Deps,
  actor: { userId: string; email: string; scopes?: readonly string[] },
  tenantId: string,
  body: Record<string, unknown>,
): Promise<PlaneBucket> {
  requirePlaneOperator(deps, actor.email, actor.scopes);
  await tenantRow(deps, tenantId);
  const name = String(body.name ?? "").trim().toLowerCase();
  if (!BUCKET.test(name)) throw new HttpError(400, "invalid", "bucket name is not valid");
  const id = crypto.randomUUID();
  const now = deps.now().toISOString();
  const status = deps.config.planeMode === "memory" ? "ready" : "pending";
  try {
    await deps.db.query(
      `INSERT INTO plane_buckets (id, tenant_id, name, status, last_error, created_at) VALUES ($1,$2,$3,$4,NULL,$5)`,
      [id, tenantId, name, status, now],
    );
  } catch (error) {
    if (typeof error === "object" && error && "code" in error && (error as { code?: string }).code === "23505") {
      throw new HttpError(409, "conflict", "That bucket already exists");
    }
    throw error;
  }
  await deps.db.query(`UPDATE plane_tenants SET status = $2, updated_at = $3 WHERE tenant_id = $1 AND status = 'ready'`, [
    tenantId,
    deps.config.planeMode === "memory" ? "ready" : "pending",
    now,
  ]);
  await recordAudit(deps, {
    tenantId,
    actorUserId: actor.userId,
    action: "plane.bucket.create",
    targetType: "bucket",
    targetId: id,
    detail: { name },
  });
  const rows = await deps.db.query<Row>(`SELECT * FROM plane_buckets WHERE id = $1`, [id]);
  return mapBucket(rows[0]!);
}

export async function listPlaneSftpUsers(deps: Deps, email: string, tenantId: string, scopes?: readonly string[]): Promise<PlaneSftpUser[]> {
  requirePlaneOperator(deps, email, scopes);
  await tenantRow(deps, tenantId);
  const rows = await deps.db.query<Row>(`SELECT * FROM plane_sftp_users WHERE tenant_id = $1 ORDER BY username ASC`, [tenantId]);
  return rows.map(mapSftp);
}

export async function createPlaneSftpUser(
  deps: Deps,
  actor: { userId: string; email: string; scopes?: readonly string[] },
  tenantId: string,
  body: Record<string, unknown>,
): Promise<IssuedPlaneSftpUser> {
  requirePlaneOperator(deps, actor.email, actor.scopes);
  const tenant = await tenantRow(deps, tenantId);
  const username = String(body.username ?? "").trim().toLowerCase();
  if (!USERNAME.test(username)) throw new HttpError(400, "invalid", "username is not valid");
  const bucket = String(body.bucket ?? tenant.default_bucket ?? "").trim().toLowerCase();
  const buckets = await deps.db.query<Row>(`SELECT name FROM plane_buckets WHERE tenant_id = $1 AND name = $2`, [tenantId, bucket]);
  if (!buckets[0]) throw new HttpError(400, "invalid", "bucket is not on this tenant");
  const password = String(body.password ?? "").trim() || newPassword();
  if (password.length < 8) throw new HttpError(400, "invalid", "A password of 8 characters is required");
  const id = crypto.randomUUID();
  const now = deps.now().toISOString();
  const status = deps.config.planeMode === "memory" ? "ready" : "pending";
  try {
    await deps.db.query(
      `INSERT INTO plane_sftp_users (id, tenant_id, username, bucket, status, password_cipher, last_error, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,NULL,$7)`,
      [id, tenantId, username, bucket, status, deps.config.planeMode === "memory" ? null : encryptString(deps.config.encryptionKey, password), now],
    );
  } catch (error) {
    if (typeof error === "object" && error && "code" in error && (error as { code?: string }).code === "23505") {
      throw new HttpError(409, "conflict", "That SFTP user already exists");
    }
    throw error;
  }
  await recordAudit(deps, {
    tenantId,
    actorUserId: actor.userId,
    action: "plane.sftp.create",
    targetType: "sftp_user",
    targetId: id,
    detail: { username, bucket },
  });
  const rows = await deps.db.query<Row>(`SELECT * FROM plane_sftp_users WHERE id = $1`, [id]);
  return { ...mapSftp(rows[0]!), password };
}

export async function listPlaneMounts(deps: Deps, email: string, scopes?: readonly string[]): Promise<PlaneMount[]> {
  requirePlaneOperator(deps, email, scopes);
  const rows = await deps.db.query<Row>(`SELECT * FROM plane_mounts ORDER BY name ASC`);
  return rows.map(mapMount);
}

export async function createPlaneMount(
  deps: Deps,
  actor: { userId: string; email: string; scopes?: readonly string[] },
  body: Record<string, unknown>,
): Promise<PlaneMount> {
  requirePlaneOperator(deps, actor.email, actor.scopes);
  const tenantId = String(body.tenantId ?? "").trim();
  await tenantRow(deps, tenantId);
  const bucket = String(body.bucket ?? "").trim().toLowerCase();
  const name = String(body.name ?? bucket).trim();
  if (!name) throw new HttpError(400, "invalid", "name is required");
  const buckets = await deps.db.query<Row>(`SELECT name FROM plane_buckets WHERE tenant_id = $1 AND name = $2`, [tenantId, bucket]);
  if (!buckets[0]) throw new HttpError(400, "invalid", "bucket is not on this tenant");
  const id = crypto.randomUUID();
  const now = deps.now().toISOString();
  let status: PlaneStatus = "pending";
  let lastError: string | null = null;
  if (deps.config.planeMode === "memory") {
    status = "ready";
  }
  await deps.db.query(
    `INSERT INTO plane_mounts (id, tenant_id, bucket, name, status, last_error, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [id, tenantId, bucket, name, status, lastError, now],
  );
  await recordAudit(deps, {
    tenantId,
    actorUserId: actor.userId,
    action: "plane.mount.create",
    targetType: "mount",
    targetId: id,
    detail: { bucket, name },
  });
  const rows = await deps.db.query<Row>(`SELECT * FROM plane_mounts WHERE id = $1`, [id]);
  return mapMount(rows[0]!);
}

export async function readPlaneStatus(deps: Deps, email: string, scopes?: readonly string[]): Promise<PlaneStatusView> {
  requirePlaneOperator(deps, email, scopes);
  const count = async (sql: string) => Number((await deps.db.query<Row>(sql))[0]?.count ?? 0);
  return {
    tenants: await count(`SELECT COUNT(*)::int AS count FROM plane_tenants`),
    buckets: await count(`SELECT COUNT(*)::int AS count FROM plane_buckets`),
    sftpUsers: await count(`SELECT COUNT(*)::int AS count FROM plane_sftp_users`),
    mounts: await count(`SELECT COUNT(*)::int AS count FROM plane_mounts`),
    pending: await count(
      `SELECT (
         (SELECT COUNT(*) FROM plane_tenants WHERE status = 'pending') +
         (SELECT COUNT(*) FROM plane_buckets WHERE status = 'pending') +
         (SELECT COUNT(*) FROM plane_sftp_users WHERE status = 'pending') +
         (SELECT COUNT(*) FROM plane_mounts WHERE status = 'pending')
       )::int AS count`,
    ),
  };
}

export async function waitForPlaneReady(deps: Deps, table: "plane_tenants" | "plane_buckets" | "plane_sftp_users" | "plane_mounts", idColumn: string, id: string): Promise<void> {
  if (deps.config.planeMode === "memory") return;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const rows = await deps.db.query<Row>(`SELECT status FROM ${table} WHERE ${idColumn} = $1`, [id]);
    const status = String(rows[0]?.status ?? "");
    if (status === "ready" || status === "unavailable" || status === "error") return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

export { markReadyIfMemory };
