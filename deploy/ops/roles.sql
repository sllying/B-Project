-- Initial, dedicated bproject cluster only. psql variables arrive on stdin.
BEGIN;
SET LOCAL log_statement = 'none';
SET LOCAL log_min_error_statement = 'panic';
SET LOCAL password_encryption = 'scram-sha-256';
CREATE ROLE bproject_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'migration_pw';
CREATE ROLE bproject_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'app_pw';
CREATE ROLE bproject_pricing LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'pricing_pw';
REVOKE ALL ON DATABASE bproject FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE CONNECT ON DATABASE postgres, template1 FROM PUBLIC;
GRANT CONNECT, TEMPORARY, CREATE ON DATABASE bproject TO bproject_migrator;
GRANT CONNECT ON DATABASE bproject TO bproject_app, bproject_pricing;
GRANT USAGE, CREATE ON SCHEMA public TO bproject_migrator;
GRANT USAGE ON SCHEMA public TO bproject_app, bproject_pricing;
COMMIT;
