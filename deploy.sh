#!/usr/bin/env bash
# Build the single Bun binary + static files and deploy to radify (app: timetracker).
set -euo pipefail
cd "$(dirname "$0")"
bun run build
radify deploy timetracker dist
