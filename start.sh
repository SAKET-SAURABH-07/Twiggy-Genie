#!/bin/sh
# Brings the database up to date, then starts the server. Both database steps are safe to repeat.
# A file, because hosts treat the quotes of an inline command differently.
set -e
node dist/db/migrate.js
node dist/db/seed-cli.js
exec node dist/server/index.js
