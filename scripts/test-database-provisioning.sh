#!/usr/bin/env bash
set -euo pipefail
project_root="$(cd "$(dirname "$0")/.." && pwd)"
# No published port or persistent volume. Only this container is removed.
container="$(docker run --rm -d --tmpfs /var/lib/postgresql:rw,size=512m \
  -e POSTGRES_PASSWORD=local-test-admin \
  -e POSTGRES_INITDB_ARGS="--auth-host=scram-sha-256 --auth-local=trust" \
  --mount "type=bind,src=$project_root/terraform/provision-database.sh,dst=/provision-database.sh,readonly" \
  postgres:18-alpine)"
trap 'docker rm -f "$container" >/dev/null' EXIT
ready=false
for attempt in {1..30}; do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
[[ "$ready" == true ]] || {
  echo 'Temporary PostgreSQL did not become ready.' >&2
  exit 1
}
admin_sql() { docker exec "$container" psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres -c "$1"; }
admin_sql "CREATE ROLE provision_admin LOGIN CREATEDB CREATEROLE PASSWORD 'local-provision-admin';"
provision() {
  docker exec -e PGHOST=127.0.0.1 -e PGUSER=provision_admin -e PGPASSWORD=local-provision-admin \
    -e PGSSLMODE=disable -e TENANT_DATABASE=timey_staging \
    -e AUTH_ROLE=timey_staging_auth -e DOMAIN_ROLE=timey_staging_domain \
    -e "AUTH_PASSWORD=$1" -e "DOMAIN_PASSWORD=$2" \
    "$container" sh /provision-database.sh
}
auth_sql() {
  docker exec -e PGPASSWORD=local-auth-password "$container" \
    psql -X -h 127.0.0.1 -U timey_staging_auth -d timey_staging -v ON_ERROR_STOP=1 -Atc "$1"
}
domain_sql() {
  docker exec -e PGPASSWORD=local-domain-password "$container" \
    psql -X -h 127.0.0.1 -U timey_staging_domain -d timey_staging -v ON_ERROR_STOP=1 -Atc "$1"
}
output="$(provision local-auth-password local-domain-password)"
[[ "$output" != *local-auth-password* && "$output" != *local-domain-password* ]]
auth_sql "CREATE TABLE auth.preserved_marker (value integer); INSERT INTO auth.preserved_marker VALUES (42);"
domain_sql "CREATE TABLE domain.preserved_marker (value integer); INSERT INTO domain.preserved_marker VALUES (7);"
if auth_sql "CREATE TABLE domain.denied (value integer);" >/dev/null 2>&1; then
  echo 'Expected the auth role to be denied access to the domain schema.' >&2
  exit 1
fi
if domain_sql "CREATE TABLE auth.denied (value integer);" >/dev/null 2>&1; then
  echo 'Expected the domain role to be denied access to the auth schema.' >&2
  exit 1
fi
provision local-auth-password local-domain-password >/dev/null 2>&1
[[ "$(auth_sql 'SELECT value FROM auth.preserved_marker;')" == 42 ]]
[[ "$(domain_sql 'SELECT value FROM domain.preserved_marker;')" == 7 ]]
if provision incorrect-password local-domain-password >/dev/null 2>&1; then
  echo 'Expected an existing auth password mismatch to fail.' >&2
  exit 1
fi
if provision local-auth-password incorrect-password >/dev/null 2>&1; then
  echo 'Expected an existing domain password mismatch to fail.' >&2
  exit 1
fi
[[ "$(auth_sql 'SELECT value FROM auth.preserved_marker;')" == 42 ]]
docker exec "$container" psql -X -v ON_ERROR_STOP=1 -U postgres -d timey_staging -c 'ALTER SCHEMA auth OWNER TO postgres;' >/dev/null
if provision local-auth-password local-domain-password >/dev/null 2>&1; then
  echo 'Expected an existing schema owner mismatch to fail.' >&2
  exit 1
fi
[[ "$(domain_sql 'SELECT value FROM domain.preserved_marker;')" == 7 ]]
echo 'PASS: fresh provision, schema isolation, existing data preserved, wrong password refused, wrong owner refused.'
