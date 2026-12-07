#!/bin/sh
# Skapar databasens två roller: ägaren (kör migreringar) och appen (omfattas av radnivåsäkerhet).
# Körs av postgres-imagen första gången volymen skapas.
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v owner_pw="$APP_OWNER_PASSWORD" -v app_pw="$APP_USER_PASSWORD" -v db="$POSTGRES_DB" <<'SQL'
CREATE ROLE app_owner LOGIN PASSWORD :'owner_pw';
CREATE ROLE app_user LOGIN PASSWORD :'app_pw';
ALTER DATABASE :"db" OWNER TO app_owner;
ALTER SCHEMA public OWNER TO app_owner;
GRANT USAGE ON SCHEMA public TO app_user;
SQL
