-- The tenant is the team. Membership roles are owner and member.
-- Drawers belong to a cabinet (projects) inside that team.
CREATE TABLE tenants (
  id uuid PRIMARY KEY,
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  version_retention integer NOT NULL DEFAULT 10,
  created_at timestamptz NOT NULL,
  CONSTRAINT tenants_version_retention_check CHECK (version_retention >= 1)
);

CREATE TABLE users (
  id uuid PRIMARY KEY,
  email text NOT NULL UNIQUE,
  name text NOT NULL,
  password_hash text,
  transfer_plan text NOT NULL DEFAULT 'free',
  kind text NOT NULL DEFAULT 'user',
  disabled_at timestamptz,
  totp_cipher text,
  totp_pending_cipher text,
  mfa_enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL,
  CONSTRAINT users_kind_check CHECK (kind IN ('user', 'service'))
);

CREATE TABLE memberships (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL,
  PRIMARY KEY (tenant_id, user_id),
  CONSTRAINT memberships_role_check CHECK (role IN ('owner', 'member'))
);

CREATE TABLE projects (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name text NOT NULL,
  kind text NOT NULL,
  description text NOT NULL DEFAULT '',
  color text,
  starred boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL
);

CREATE TABLE project_members (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL,
  PRIMARY KEY (project_id, user_id),
  CONSTRAINT project_members_role_check CHECK (role IN ('owner', 'member'))
);

CREATE TABLE portals (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE drawers (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name text NOT NULL,
  mode text NOT NULL,
  backend_kind text NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  color text,
  starred boolean NOT NULL DEFAULT false,
  notes text NOT NULL DEFAULT '',
  endpoint text,
  region text,
  bucket text,
  prefix text NOT NULL DEFAULT '',
  path_style boolean NOT NULL DEFAULT true,
  access_key text,
  secret_cipher text,
  health_ok boolean,
  health_message text,
  health_checked_at timestamptz,
  cache_listed_at timestamptz,
  created_at timestamptz NOT NULL
);

CREATE TABLE nodes (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  drawer_id uuid NOT NULL REFERENCES drawers(id) ON DELETE CASCADE,
  parent_id uuid REFERENCES nodes(id) ON DELETE CASCADE,
  backend_key text NOT NULL,
  kind text NOT NULL,
  name text NOT NULL,
  size bigint,
  content_type text,
  modified_at timestamptz,
  etag text,
  starred boolean NOT NULL DEFAULT false,
  color text,
  sort_order integer NOT NULL DEFAULT 0,
  incomplete boolean NOT NULL DEFAULT false,
  cached_at timestamptz NOT NULL,
  UNIQUE (drawer_id, backend_key)
);

CREATE TABLE grants (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  node_id uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  portal_id uuid REFERENCES portals(id) ON DELETE CASCADE,
  grantee_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  grantee_email text,
  anyone_with_link boolean NOT NULL DEFAULT false,
  password_hash text,
  token_hash text,
  token_cipher text,
  can_list boolean NOT NULL DEFAULT false,
  can_download boolean NOT NULL DEFAULT false,
  can_upload boolean NOT NULL DEFAULT false,
  can_delete boolean NOT NULL DEFAULT false,
  can_reshare boolean NOT NULL DEFAULT false,
  expires_at timestamptz,
  download_cap integer,
  download_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL
);

CREATE TABLE sessions (
  id uuid PRIMARY KEY,
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  active_tenant_id uuid REFERENCES tenants(id) ON DELETE SET NULL,
  kind text NOT NULL,
  portal_id uuid,
  guest_email text,
  link_grant_id uuid,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE activity (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id uuid,
  node_id uuid,
  actor_user_id uuid,
  actor_email text,
  kind text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL
);

CREATE TABLE publications (
  id uuid PRIMARY KEY,
  public_id text NOT NULL UNIQUE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  node_id uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  title text NOT NULL,
  visibility text NOT NULL,
  note text NOT NULL DEFAULT '',
  download_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL,
  unpublished_at timestamptz
);

CREATE TABLE tickets (
  id uuid PRIMARY KEY,
  publication_id uuid NOT NULL REFERENCES publications(id) ON DELETE CASCADE,
  visitor_hash text NOT NULL,
  user_id uuid,
  plan text NOT NULL,
  created_at timestamptz NOT NULL,
  ready_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  bytes_sent bigint NOT NULL DEFAULT 0,
  active_connection boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'open'
);

CREATE TABLE upload_sessions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  drawer_id uuid NOT NULL,
  folder_id uuid NOT NULL,
  actor_user_id uuid,
  backend_key text NOT NULL,
  name text NOT NULL,
  size bigint NOT NULL,
  content_type text,
  transport text NOT NULL,
  multipart_upload_id text,
  status text NOT NULL DEFAULT 'open',
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE jobs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  drawer_id uuid,
  project_id uuid,
  kind text NOT NULL,
  status text NOT NULL,
  progress integer NOT NULL DEFAULT 0,
  message text,
  error text,
  payload jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE preferences (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  pane_sizes jsonb NOT NULL,
  view_mode text NOT NULL DEFAULT 'grid',
  zoom integer NOT NULL DEFAULT 2,
  last_project_id uuid,
  default_project_id uuid,
  location_tabs jsonb NOT NULL DEFAULT '[]',
  favorites_only boolean NOT NULL DEFAULT false,
  starred_first boolean NOT NULL DEFAULT false,
  PRIMARY KEY (user_id, tenant_id)
);

CREATE TABLE magic_links (
  token_hash text PRIMARY KEY,
  email text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE transfer_settings (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  free_wait_seconds integer NOT NULL,
  free_bytes_per_second integer NOT NULL,
  free_daily_bytes bigint NOT NULL,
  free_cooldown_seconds integer NOT NULL,
  paid_bytes_per_second integer NOT NULL,
  paid_daily_bytes bigint NOT NULL,
  ticket_ttl_seconds integer NOT NULL
);

CREATE TABLE abuse_reports (
  id uuid PRIMARY KEY,
  publication_id uuid NOT NULL REFERENCES publications(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL,
  note text NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE api_keys (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  key_prefix text NOT NULL,
  scopes jsonb NOT NULL,
  expires_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL
);

CREATE TABLE file_versions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  node_id uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  version integer NOT NULL,
  storage_key text NOT NULL,
  size bigint,
  author_user_id uuid,
  created_at timestamptz NOT NULL,
  UNIQUE (node_id, version)
);

CREATE TABLE audit_log (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  actor_user_id uuid,
  action text NOT NULL,
  target_type text,
  target_id text,
  detail jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL
);

CREATE TABLE mfa_recovery_codes (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_cipher text NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL
);

CREATE TABLE mfa_challenges (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL
);

-- Stored width matches EMBEDDING_DIMENSIONS in embed.ts.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE embeddings (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  node_id uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  chunk_index integer NOT NULL,
  content text NOT NULL,
  embedding vector(64) NOT NULL,
  created_at timestamptz NOT NULL,
  UNIQUE (node_id, chunk_index)
);

CREATE INDEX nodes_parent_idx ON nodes (drawer_id, parent_id);
CREATE INDEX embeddings_project_idx ON embeddings (project_id, tenant_id);
CREATE INDEX embeddings_cosine_idx ON embeddings USING hnsw (embedding vector_cosine_ops);
CREATE INDEX nodes_sort_idx ON nodes (drawer_id, parent_id, sort_order);
CREATE INDEX file_versions_node_idx ON file_versions (node_id, version);
CREATE INDEX api_keys_tenant_idx ON api_keys (tenant_id, user_id);
CREATE INDEX audit_log_tenant_idx ON audit_log (tenant_id, created_at);
CREATE INDEX mfa_recovery_codes_user_idx ON mfa_recovery_codes (user_id);
CREATE INDEX nodes_name_idx ON nodes (tenant_id, name);
CREATE INDEX activity_project_idx ON activity (project_id, created_at);
CREATE INDEX tickets_visitor_idx ON tickets (visitor_hash, created_at);
CREATE INDEX grants_portal_idx ON grants (portal_id);

-- Plane operator resources. Cabinet tenants stay the team.
CREATE TABLE plane_tenants (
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

CREATE TABLE plane_buckets (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name text NOT NULL,
  status text NOT NULL,
  last_error text,
  created_at timestamptz NOT NULL,
  UNIQUE (tenant_id, name),
  CONSTRAINT plane_buckets_status_check CHECK (status IN ('pending', 'ready', 'error'))
);

CREATE TABLE plane_sftp_users (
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

CREATE TABLE plane_mounts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  bucket text NOT NULL,
  name text NOT NULL,
  status text NOT NULL,
  last_error text,
  created_at timestamptz NOT NULL,
  CONSTRAINT plane_mounts_status_check CHECK (status IN ('pending', 'ready', 'unavailable', 'error'))
);

CREATE INDEX plane_buckets_tenant_idx ON plane_buckets (tenant_id);
CREATE INDEX plane_sftp_users_tenant_idx ON plane_sftp_users (tenant_id);
CREATE INDEX plane_mounts_tenant_idx ON plane_mounts (tenant_id);
