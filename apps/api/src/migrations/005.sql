-- Plane operator resources. Cabinet tenants stay the team.
-- Gateway keys are stored encrypted so hosted drawers can bind per team.
-- SFTP passwords are held only until the reconciler creates the SFTPGo user.

CREATE TABLE IF NOT EXISTS plane_tenants (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  slug text NOT NULL UNIQUE,
  status text NOT NULL,
  gateway_port integer,
  gateway_endpoint text,
  default_bucket text,
  access_key text,
  secret_cipher text,
  last_error text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT plane_tenants_status_check CHECK (status IN ('pending', 'ready', 'error'))
);

CREATE TABLE IF NOT EXISTS plane_buckets (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name text NOT NULL,
  status text NOT NULL,
  last_error text,
  created_at timestamptz NOT NULL,
  UNIQUE (tenant_id, name),
  CONSTRAINT plane_buckets_status_check CHECK (status IN ('pending', 'ready', 'error'))
);

CREATE TABLE IF NOT EXISTS plane_sftp_users (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  username text NOT NULL UNIQUE,
  bucket text NOT NULL,
  status text NOT NULL,
  password_cipher text,
  last_error text,
  created_at timestamptz NOT NULL,
  CONSTRAINT plane_sftp_users_status_check CHECK (status IN ('pending', 'ready', 'error'))
);

CREATE TABLE IF NOT EXISTS plane_mounts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  bucket text NOT NULL,
  name text NOT NULL,
  status text NOT NULL,
  last_error text,
  created_at timestamptz NOT NULL,
  CONSTRAINT plane_mounts_status_check CHECK (status IN ('pending', 'ready', 'unavailable', 'error'))
);

CREATE INDEX IF NOT EXISTS plane_buckets_tenant_idx ON plane_buckets (tenant_id);
CREATE INDEX IF NOT EXISTS plane_sftp_users_tenant_idx ON plane_sftp_users (tenant_id);
CREATE INDEX IF NOT EXISTS plane_mounts_tenant_idx ON plane_mounts (tenant_id);
