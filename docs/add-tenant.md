# Add a tenant

The supported path is Admin in the cabinet. A plane operator creates the tenant there. That writes the team, keys, bucket, and gateway process.

The example tenant is `acme`. A new tenant such as `north` gets `north-plain` and its own `rclone serve s3` process.

## Cabinet

1. Sign in as the seed operator, or as an email in `ADMIN_EMAILS`.
2. Open Admin.
3. Create the tenant. Copy the access key and secret. They are shown once.
4. Add more buckets if you need them.
5. Create an SFTP user aimed at that tenant. Copy the password. It is shown once.
6. Create a mount if the host has `/dev/fuse`. If FUSE is missing, the mount is recorded as unavailable.

Hosted drawers in that team use the tenant gateway. Linked drawers still point at another S3-compatible endpoint.

## Recovery

Use this path only when the reconciler cannot write config.

### 1. Backend path

Local:

```sh
mkdir -p data/backend/north/plain
```

SFTP, on the remote you already operate:

```sh
mkdir -p ~/customers/north/plain
```

Skip crypt and shard until you want those layers.

### 2. rclone remotes

Edit the gitignored `secrets/rclone.json`. The `rclone_conf` string is rclone ini.

Local plain:

```ini
[north-plain]
type = alias
remote = localbox:/data/north/plain

[gateway-north]
type = combine
upstreams = north-plain=north-plain:
```

Append `north-plain=north-plain:` to `[gateway]` `upstreams` so admin can see it. Upstream names must be unique.

Optional SFTP. Replace the host, user, and password. Do not commit them.

```ini
[backend]
type = sftp
host = sftp.example.com
user = storage
pass = CHANGE_ME
shell_type = unix
md5sum_command = none
sha1sum_command = none

[north-plain]
type = alias
remote = backend:customers/north/plain
```

Pin the host key in a gitignored `known_hosts` and set `known_hosts_file` on that remote. Do not commit the pin.

Optional crypt and chunker:

```ini
[north-crypt]
type = crypt
remote = backend:customers/north/crypt
password = CHANGE_ME
password2 = CHANGE_ME
filename_encryption = standard
directory_name_encryption = true

[north-shard]
type = chunker
remote = backend:customers/north/shard
chunk_size = 2Gi
```

Obscure crypt passwords with `rclone obscure` before saving them. The example stack does not enable these layers.

### 3. tenants.json

Edit gitignored `secrets/tenants.json`:

```json
"north": {
  "access_key": "CHANGE_ME_ACCESS",
  "secret_key": "CHANGE_ME_SECRET",
  "buckets": ["north-plain"],
  "sftpgo_user": "north"
}
```

Generate the key locally. Do not commit it.

### 4. Restart

The `gateways` supervisor starts one process per tenant in `tenants.json`. Restart the stack after a hand edit.

```sh
docker compose up -d --build
```

SFTPGo users created by Admin use path style and the tenant gateway. You can still add a user in the SFTPGo UI if you need to recover.
