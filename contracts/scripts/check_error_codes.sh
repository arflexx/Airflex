#!/usr/bin/env bash
# Fails if any ContractError variant in the escrow or marketplace contract is
# not documented in ERROR_CODES.md as a "### `N` — `Name`" entry (issue #864).
set -euo pipefail
cd "$(dirname "$0")/.."

missing=0
for contract in escrow marketplace; do
  while read -r name code; do
    if ! grep -q "^### \`${code}\` — \`${name}\`" ERROR_CODES.md; then
      echo "ERROR_CODES.md is missing ${contract} ContractError::${name} = ${code}" >&2
      missing=1
    fi
  done < <(awk '/pub enum ContractError/,/^}/' "${contract}/src/lib.rs" \
    | sed -nE 's/^[[:space:]]+([A-Z][A-Za-z0-9]*)[[:space:]]*=[[:space:]]*([0-9]+),?.*/\1 \2/p')
done

if [ "$missing" -ne 0 ]; then
  echo "Document the variants above in contracts/ERROR_CODES.md." >&2
  exit 1
fi
echo "ERROR_CODES.md documents every ContractError variant."
