#!/bin/sh
# Container entrypoint: apply pending Prisma migrations, then run the API.
# `migrate deploy` only applies committed migrations (never resets or
# generates); with nothing pending it exits in about a second. If it fails,
# the container exits and the host keeps the previous version running.
set -e
node node_modules/prisma/build/index.js migrate deploy
exec node dist/main.js
