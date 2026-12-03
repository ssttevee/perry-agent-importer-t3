#!/usr/bin/env bash
# Copy the import format from a Perry checkout into vendor/perry/.
# Usage: scripts/sync-perry-format.sh <path to the Perry checkout>
# The environment variable PERRY_DIR works too.
set -euo pipefail

perry="${1:-${PERRY_DIR:-}}"
if [ -z "$perry" ] || [ ! -f "$perry/docs/import-format.md" ]; then
  echo "Give the path of a Perry checkout (it must have docs/import-format.md)." >&2
  exit 2
fi

root="$(cd "$(dirname "$0")/.." && pwd)"
dest="$root/vendor/perry"
fixtures="$perry/crates/perry-server/tests/fixtures/import"

rm -rf "$dest"
mkdir -p "$dest/fixtures"
cp "$perry/docs/import-format.md" "$dest/import-format.md"
cp "$perry/docs/import-format.schema.json" "$dest/import-format.schema.json"
cp "$fixtures"/*.tar "$dest/fixtures/"

# The commit is the last commit that changed the format files.
commit="$(git -C "$perry" log -1 --format=%H -- \
  docs/import-format.md docs/import-format.schema.json \
  crates/perry-server/tests/fixtures/import)"
printf '%s\n' "$commit" > "$dest/SOURCE"
echo "Vendored the Perry format from commit $commit."
