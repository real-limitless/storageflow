import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const repo = path.resolve(import.meta.dirname, "../../..");
const dokployFile = path.join(repo, "docker-compose.dokploy.yml");
const localFile = path.join(repo, "docker-compose.yml");

const requiredEnv = {
  POSTGRES_PASSWORD: "dokploy-config-check",
  APP_ENCRYPTION_KEY: "a".repeat(64),
  SFTPGO_ADMIN_PASSWORD: "dokploy-config-check",
  SEED_PASSWORD: "dokploy-config-check",
  PUBLIC_ORIGIN: "https://example.com",
};

function serviceBlocks(text: string): Map<string, string> {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line === "services:");
  assert.ok(start >= 0, "services");
  const blocks = new Map<string, string>();
  let name = "";
  let buf: string[] = [];
  const flush = () => {
    if (name) blocks.set(name, buf.join("\n"));
  };
  for (const line of lines.slice(start + 1)) {
    if (/^[A-Za-z]/.test(line)) break;
    const heading = /^  ([a-z0-9-]+):\s*$/.exec(line);
    if (heading) {
      flush();
      name = heading[1] ?? "";
      buf = [];
      continue;
    }
    buf.push(line);
  }
  flush();
  return blocks;
}

function dockerReady(): boolean {
  return spawnSync("docker", ["info"], { encoding: "utf8" }).status === 0;
}

test("dokploy compose publishes no host ports and requires secrets", () => {
  const text = fs.readFileSync(dokployFile, "utf8");
  assert.doesNotMatch(text, /^\s*ports\s*:/m);
  assert.doesNotMatch(text, /published\s*:/);
  assert.doesNotMatch(text, /\.\/data\/backend/);
  assert.doesNotMatch(text, /\.\/data\/media/);
  assert.doesNotMatch(text, /\.\/secrets:/);
  assert.match(text, /backend-data:\/data/);
  assert.match(text, /media-data:\/mnt\/media/);
  assert.match(text, /pg-data:\/var\/lib\/postgresql\/data/);
  assert.match(text, /\$\{STORAGEFLOW_SECRETS_DIR:-secrets-data\}:\/config:ro/);
  assert.match(text, /\$\{POSTGRES_PASSWORD:\?required\}/);
  assert.match(text, /\$\{APP_ENCRYPTION_KEY:\?required\}/);
  assert.match(text, /\$\{SFTPGO_ADMIN_PASSWORD:\?required\}/);
  assert.match(text, /\$\{SEED_PASSWORD:\?/);
  assert.match(text, /\$\{PUBLIC_ORIGIN:\?/);
  assert.doesNotMatch(text, /POSTGRES_PASSWORD:-/);
  assert.doesNotMatch(text, /0\.0\.0\.0/);
  assert.doesNotMatch(text, /traefik\./i);

  const blocks = serviceBlocks(text);
  for (const name of ["config-bootstrap", "s3-through", "s3-cache", "gateways", "plane-reconciler", "sftpgo", "media-mount", "postgres", "api", "web"]) {
    assert.ok(blocks.has(name), name);
  }
  assert.equal(blocks.has("s3-acme"), false);
  const bootstrap = blocks.get("config-bootstrap") ?? "";
  assert.match(bootstrap, /\/opt\/storageflow\/bootstrap-hosted-config\.sh/);
  assert.match(bootstrap, /restart:\s*"no"/);
  assert.match(bootstrap, /\*config-volume-rw/);
  assert.doesNotMatch(bootstrap, /\*config-volume(?!-rw)/);
  assert.doesNotMatch(bootstrap, /unless-stopped/);
  assert.match(text, /\$\{STORAGEFLOW_SECRETS_DIR:-secrets-data\}:\/config(?!:ro)/);
  assert.match(text, /\$\{STORAGEFLOW_ENCRYPTED_DIR:-encrypted-data\}:\/encrypted:ro/);
  assert.match(text, /condition: service_completed_successfully/);
  for (const name of ["s3-through", "s3-cache", "gateways", "media-mount", "api"]) {
    const block = blocks.get(name) ?? "";
    assert.match(block, /\*config-volume(?!-rw)/, name);
    assert.match(block, /<<: \*depends-config/, name);
  }
  const reconciler = blocks.get("plane-reconciler") ?? "";
  assert.match(reconciler, /\*config-volume-rw/);
  assert.match(reconciler, /plane-reconciler\.ts/);
  const web = blocks.get("web") ?? "";
  assert.match(web, /dokploy-network/);
  assert.match(web, /"80"/);
  assert.doesNotMatch(web, /^\s*ports\s*:/m);
  for (const name of ["postgres", "sftpgo"]) {
    const block = blocks.get(name) ?? "";
    assert.doesNotMatch(block, /^\s*ports\s*:/m, name);
    assert.doesNotMatch(block, /dokploy-network/, name);
  }
  assert.doesNotMatch(blocks.get("sftpgo") ?? "", /2022/);
  for (const name of ["api", "web", "s3-through", "s3-cache", "gateways", "plane-reconciler"]) {
    const block = blocks.get(name) ?? "";
    assert.doesNotMatch(block, /^\s*ports\s*:/m, name);
    assert.doesNotMatch(block, /0\.0\.0\.0/, name);
  }
  for (const [name, block] of blocks) {
    if (name === "web") continue;
    assert.doesNotMatch(block, /dokploy-network/, name);
  }
  assert.match(text, /dokploy-network:\n\s+external:\s+true/);

  const nginx = fs.readFileSync(path.join(repo, "apps/web/nginx.conf"), "utf8");
  assert.match(nginx, /listen 80;/);
  assert.match(nginx, /proxy_pass http:\/\/api:8787\//);
  assert.match(text, /drakkan\/sftpgo:v2\.7\.6/);
  assert.match(text, /pgvector\/pgvector:0\.8\.7-pg16/);
  assert.doesNotMatch(text, /drakkan\/sftpgo:v2\s*$/m);
  assert.doesNotMatch(text, /pgvector\/pgvector:pg16\s*$/m);
});

test("local compose is for development and binds published ports to loopback", () => {
  const text = fs.readFileSync(localFile, "utf8");
  assert.match(text, /Local development only/);
  assert.match(text, /docker-compose\.dokploy\.yml/);
  for (const port of ["5432:5432", "8787:8787", "5173:80", "5179:8080", "2022:2022", "8794:8080", "8795:8080"]) {
    assert.ok(text.includes("${SF_PUBLISH_HOST:?required}:" + port), port);
  }
  assert.doesNotMatch(text, /^\s+- "[0-9]+:/m);
  assert.doesNotMatch(text, /^\s+- "[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+:/m);
  assert.match(text, /POSTGRES_PASSWORD:\?required/);
  assert.doesNotMatch(text, /POSTGRES_PASSWORD:-/);
  assert.match(text, /drakkan\/sftpgo:v2\.7\.6/);
  assert.match(text, /pgvector\/pgvector:0\.8\.7-pg16/);
  assert.match(text, /\.\/data\/backend:\/data/);
  assert.match(text, /\.\/secrets:\/config:ro/);
  assert.match(text, /gateways:/);
  assert.match(text, /plane-reconciler:/);
  assert.doesNotMatch(text, /s3-acme:/);
  assert.doesNotMatch(text, /config-bootstrap/);
  assert.doesNotMatch(text, /bootstrap-hosted-config/);
});

test("nginx sets a finite body limit and forwards proxy headers", () => {
  const nginx = fs.readFileSync(path.join(repo, "apps/web/nginx.conf"), "utf8");
  const dockerfile = fs.readFileSync(path.join(repo, "apps/web/Dockerfile"), "utf8");
  assert.doesNotMatch(nginx, /client_max_body_size\s+0\b/);
  assert.match(nginx, /client_max_body_size \$\{CLIENT_MAX_BODY_SIZE\}/);
  assert.match(nginx, /location \/api\/ \{[^}]*client_max_body_size \$\{API_CLIENT_MAX_BODY_SIZE\}/s);
  assert.match(nginx, /proxy_set_header X-Real-IP \$remote_addr;/);
  assert.match(nginx, /proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;/);
  assert.match(nginx, /proxy_set_header X-Request-Id \$request_id;/);
  assert.match(dockerfile, /CLIENT_MAX_BODY_SIZE=1m/);
  assert.match(dockerfile, /API_CLIENT_MAX_BODY_SIZE=1024m/);
  assert.match(dockerfile, /\/etc\/nginx\/templates\/default\.conf\.template/);
});

test("rendered dokploy config has no published ports", { skip: !dockerReady() }, () => {
  const emptyEnv = path.join(os.tmpdir(), "storageflow-dokploy-empty.env");
  fs.writeFileSync(emptyEnv, "");
  const base = ["compose", "--env-file", emptyEnv, "-f", dokployFile, "config"];
  const { POSTGRES_PASSWORD: _ignored, ...withoutPostgres } = requiredEnv;
  const missing = spawnSync("docker", base, {
    cwd: repo,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "/tmp", ...withoutPostgres },
  });
  assert.notEqual(missing.status, 0);
  assert.match(`${missing.stderr}\n${missing.stdout}`, /POSTGRES_PASSWORD/);

  const rendered = spawnSync("docker", base, {
    cwd: repo,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "/tmp", ...requiredEnv },
  });
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.doesNotMatch(rendered.stdout, /^\s*ports\s*:/m);
  assert.doesNotMatch(rendered.stdout, /published\s*:/);
  assert.doesNotMatch(rendered.stdout, /0\.0\.0\.0/);
  assert.doesNotMatch(rendered.stdout, /traefik\./i);
  assert.doesNotMatch(rendered.stdout, /2022/);
  assert.match(rendered.stdout, /backend-data:/);
  assert.match(rendered.stdout, /secrets-data:/);
  assert.match(rendered.stdout, /encrypted-data:/);
  assert.match(rendered.stdout, /dokploy-network:/);
  assert.match(rendered.stdout, /config-bootstrap:/);
  assert.match(rendered.stdout, /service_completed_successfully/);
  assert.match(rendered.stdout, /bootstrap-hosted-config\.sh/);
  assert.doesNotMatch(rendered.stdout, /\.\/data\/backend/);
  assert.doesNotMatch(rendered.stdout, /\.\/secrets/);

  const bound = spawnSync("docker", base, {
    cwd: repo,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      ...requiredEnv,
      STORAGEFLOW_SECRETS_DIR: "/var/lib/storageflow/secrets",
    },
  });
  assert.equal(bound.status, 0, bound.stderr);
  assert.match(bound.stdout, /source: \/var\/lib\/storageflow\/secrets/);
  assert.match(bound.stdout, /target: \/config/);
  assert.doesNotMatch(bound.stdout, /^\s*ports\s*:/m);

  const encrypted = spawnSync("docker", base, {
    cwd: repo,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      ...requiredEnv,
      STORAGEFLOW_ENCRYPTED_DIR: "/var/lib/storageflow/encrypted",
    },
  });
  assert.equal(encrypted.status, 0, encrypted.stderr);
  assert.match(encrypted.stdout, /source: \/var\/lib\/storageflow\/encrypted/);
  assert.match(encrypted.stdout, /target: \/encrypted/);
  assert.match(encrypted.stdout, /read_only: true/);
});
