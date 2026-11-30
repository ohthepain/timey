#!/bin/sh
set -eu
# psql reads secrets from the container environment. Quiet mode keeps generated
# statements, including passwords, out of the task logs.
# Existing roles, passwords, databases, and rows are deliberately preserved.
psql -q -X -v ON_ERROR_STOP=1 -d postgres <<'SQL'
\getenv db TENANT_DATABASE
\getenv auth_role AUTH_ROLE
\getenv domain_role DOMAIN_ROLE
\getenv auth_password AUTH_PASSWORD
\getenv domain_password DOMAIN_PASSWORD
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'auth_role', :'auth_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'auth_role')
\gexec
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'domain_role', :'domain_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'domain_role')
\gexec
SELECT format('GRANT %I TO %I WITH SET TRUE', :'auth_role', current_user)
WHERE NOT pg_has_role(current_user, :'auth_role', 'SET')
\gexec
SELECT format('GRANT %I TO %I WITH SET TRUE', :'domain_role', current_user)
WHERE NOT pg_has_role(current_user, :'domain_role', 'SET')
\gexec
SELECT format('CREATE DATABASE %I', :'db')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'db')
\gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'db')
\gexec
-- Drizzle migrate issues CREATE SCHEMA IF NOT EXISTS for its history schema.
-- PostgreSQL requires CREATE on the database for that statement, so these roles keep it.
-- Schema privileges still stop each role from using the other's objects.
SELECT format('GRANT CONNECT, CREATE ON DATABASE %I TO %I', :'db', :'auth_role')
\gexec
SELECT format('GRANT CONNECT, CREATE ON DATABASE %I TO %I', :'db', :'domain_role')
\gexec
SQL

psql -q -X -v ON_ERROR_STOP=1 -d "$TENANT_DATABASE" <<'SQL'
\getenv auth_role AUTH_ROLE
\getenv domain_role DOMAIN_ROLE
SELECT CASE
  WHEN NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'auth') THEN 1
  WHEN EXISTS (
    SELECT 1 FROM pg_namespace
    WHERE nspname = 'auth' AND pg_get_userbyid(nspowner) = :'auth_role'
  ) THEN 1
  ELSE 0 END AS auth_owner_ok
\gset
\if :auth_owner_ok
\else
  \echo 'auth schema has a different owner; refusing to alter it.'
  SELECT 1 / 0 AS incompatible_existing_schema;
\endif
SELECT CASE
  WHEN NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'auth_migrations') THEN 1
  WHEN EXISTS (
    SELECT 1 FROM pg_namespace
    WHERE nspname = 'auth_migrations' AND pg_get_userbyid(nspowner) = :'auth_role'
  ) THEN 1
  ELSE 0 END AS auth_migrations_owner_ok
\gset
\if :auth_migrations_owner_ok
\else
  \echo 'auth_migrations schema has a different owner; refusing to alter it.'
  SELECT 1 / 0 AS incompatible_existing_schema;
\endif
SELECT CASE
  WHEN NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'domain') THEN 1
  WHEN EXISTS (
    SELECT 1 FROM pg_namespace
    WHERE nspname = 'domain' AND pg_get_userbyid(nspowner) = :'domain_role'
  ) THEN 1
  ELSE 0 END AS domain_owner_ok
\gset
\if :domain_owner_ok
\else
  \echo 'domain schema has a different owner; refusing to alter it.'
  SELECT 1 / 0 AS incompatible_existing_schema;
\endif
SELECT CASE
  WHEN NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'domain_migrations') THEN 1
  WHEN EXISTS (
    SELECT 1 FROM pg_namespace
    WHERE nspname = 'domain_migrations' AND pg_get_userbyid(nspowner) = :'domain_role'
  ) THEN 1
  ELSE 0 END AS domain_migrations_owner_ok
\gset
\if :domain_migrations_owner_ok
\else
  \echo 'domain_migrations schema has a different owner; refusing to alter it.'
  SELECT 1 / 0 AS incompatible_existing_schema;
\endif
SELECT format('SET ROLE %I', :'auth_role')
\gexec
CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS auth_migrations;
RESET ROLE;
SELECT format('SET ROLE %I', :'domain_role')
\gexec
CREATE SCHEMA IF NOT EXISTS domain;
CREATE SCHEMA IF NOT EXISTS domain_migrations;
RESET ROLE;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA auth FROM PUBLIC;
REVOKE ALL ON SCHEMA auth_migrations FROM PUBLIC;
REVOKE ALL ON SCHEMA domain FROM PUBLIC;
REVOKE ALL ON SCHEMA domain_migrations FROM PUBLIC;
SELECT CASE WHEN pg_get_userbyid(nspowner) = :'auth_role' THEN 1 ELSE 0 END AS auth_owns
FROM pg_namespace WHERE nspname = 'auth'
\gset
\if :auth_owns
\else
  \echo 'auth schema has a different owner; refusing to alter it.'
  SELECT 1 / 0 AS incompatible_existing_schema;
\endif
SELECT CASE WHEN pg_get_userbyid(nspowner) = :'auth_role' THEN 1 ELSE 0 END AS auth_migrations_owned
FROM pg_namespace WHERE nspname = 'auth_migrations'
\gset
\if :auth_migrations_owned
\else
  \echo 'auth_migrations schema has a different owner; refusing to alter it.'
  SELECT 1 / 0 AS incompatible_existing_schema;
\endif
SELECT CASE WHEN pg_get_userbyid(nspowner) = :'domain_role' THEN 1 ELSE 0 END AS domain_owns
FROM pg_namespace WHERE nspname = 'domain'
\gset
\if :domain_owns
\else
  \echo 'domain schema has a different owner; refusing to alter it.'
  SELECT 1 / 0 AS incompatible_existing_schema;
\endif
SELECT CASE WHEN pg_get_userbyid(nspowner) = :'domain_role' THEN 1 ELSE 0 END AS domain_migrations_owned
FROM pg_namespace WHERE nspname = 'domain_migrations'
\gset
\if :domain_migrations_owned
\else
  \echo 'domain_migrations schema has a different owner; refusing to alter it.'
  SELECT 1 / 0 AS incompatible_existing_schema;
\endif
SELECT CASE
  WHEN has_schema_privilege(:'domain_role', 'auth', 'USAGE')
    OR has_schema_privilege(:'domain_role', 'auth', 'CREATE')
    OR has_schema_privilege(:'auth_role', 'domain', 'USAGE')
    OR has_schema_privilege(:'auth_role', 'domain', 'CREATE')
  THEN 1 ELSE 0 END AS isolation_failed
\gset
\if :isolation_failed
  \echo 'auth and domain roles can see one another; refusing to continue.'
  SELECT 1 / 0 AS schema_isolation_failed;
\endif
SQL

# Confirm the generated application credentials work even if the roles existed.
PGUSER="$AUTH_ROLE" PGPASSWORD="$AUTH_PASSWORD" \
  psql -q -X -v ON_ERROR_STOP=1 -d "$TENANT_DATABASE" -c 'SELECT 1 AS auth_connection_verified;'
PGUSER="$DOMAIN_ROLE" PGPASSWORD="$DOMAIN_PASSWORD" \
  psql -q -X -v ON_ERROR_STOP=1 -d "$TENANT_DATABASE" -c 'SELECT 1 AS domain_connection_verified;'
echo 'Tenant database is ready; existing data was preserved.'
