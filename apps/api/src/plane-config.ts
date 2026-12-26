import fs from "node:fs";
import path from "node:path";

export interface PlaneTenantSecret {
  slug: string;
  accessKey: string;
  secretKey: string;
  buckets: string[];
  sftpgoUser: string;
}

export interface PlaneConfigInput {
  adminAccessKey: string;
  adminSecretKey: string;
  tenants: PlaneTenantSecret[];
}

export function encryptedConfigActive(env: NodeJS.ProcessEnv = process.env, encryptedDir = "/encrypted"): boolean {
  return Boolean(env.SOPS_AGE_KEY) && fs.existsSync(path.join(encryptedDir, "tenants.json.sops")) && fs.existsSync(path.join(encryptedDir, "rclone.json.sops"));
}

export function renderRcloneConf(tenants: PlaneTenantSecret[]): string {
  const lines = ["[localbox]", "type = local", ""];
  const adminUpstreams: string[] = [];
  for (const tenant of tenants) {
    for (const bucket of tenant.buckets) {
      lines.push(`[${bucket}]`, "type = alias", `remote = localbox:/data/${tenant.slug}/plain`, "");
      adminUpstreams.push(`${bucket}=${bucket}:`);
    }
    const combine = tenant.buckets.map((bucket) => `${bucket}=${bucket}:`).join(" ");
    lines.push(`[gateway-${tenant.slug}]`, "type = combine", `upstreams = ${combine}`, "");
  }
  lines.push("[gateway]", "type = combine", `upstreams = ${adminUpstreams.join(" ")}`, "");
  return lines.join("\n");
}

export function renderTenantsJson(input: PlaneConfigInput): string {
  const body: Record<string, { access_key: string; secret_key: string; buckets: string[]; sftpgo_user: string }> = {
    admin: {
      access_key: input.adminAccessKey,
      secret_key: input.adminSecretKey,
      buckets: ["*"],
      sftpgo_user: "admin-s3",
    },
  };
  for (const tenant of input.tenants) {
    body[tenant.slug] = {
      access_key: tenant.accessKey,
      secret_key: tenant.secretKey,
      buckets: tenant.buckets,
      sftpgo_user: tenant.sftpgoUser,
    };
  }
  return `${JSON.stringify(body, null, 2)}\n`;
}

export function writePlaneConfig(configDir: string, input: PlaneConfigInput): void {
  fs.mkdirSync(configDir, { recursive: true });
  const tenantsPath = path.join(configDir, "tenants.json");
  const rclonePath = path.join(configDir, "rclone.json");
  const tenantsTmp = `${tenantsPath}.tmp`;
  const rcloneTmp = `${rclonePath}.tmp`;
  fs.writeFileSync(tenantsTmp, renderTenantsJson(input), { mode: 0o600 });
  fs.writeFileSync(rcloneTmp, `${JSON.stringify({ rclone_conf: renderRcloneConf(input.tenants) }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tenantsTmp, tenantsPath);
  fs.renameSync(rcloneTmp, rclonePath);
}

export function readAdminKeys(configDir: string): { accessKey: string; secretKey: string } {
  const file = path.join(configDir, "tenants.json");
  if (!fs.existsSync(file)) return { accessKey: "", secretKey: "" };
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { admin?: { access_key?: string; secret_key?: string } };
  return {
    accessKey: parsed.admin?.access_key ?? "",
    secretKey: parsed.admin?.secret_key ?? "",
  };
}

export function ensureBucketDir(backendDir: string, slug: string): void {
  fs.mkdirSync(path.join(backendDir, slug, "plain"), { recursive: true });
}
