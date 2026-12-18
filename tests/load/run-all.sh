#!/usr/bin/env bash
set -euo pipefail

if [[ -z "${LOAD_TEST_BASE_URL:-}" ]]; then
  echo "LOAD_TEST_BASE_URL is required" >&2
  exit 1
fi

SCRIPTS=(marketplace.js otp-burst.js trade-create.js)
OUT_DIR="${LOAD_TEST_OUTPUT_DIR:-./load-results}"
mkdir -p "$OUT_DIR"
status=0

for script in "${SCRIPTS[@]}"; do
  name="${script%.js}"
  if [[ "$script" == "trade-create.js" && -z "${LOAD_TEST_AUTH_TOKEN:-}" ]]; then
    echo "Skipping trade-create.js (set LOAD_TEST_AUTH_TOKEN to include it)" >&2
    continue
  fi
  # Keep running the remaining scenarios when k6 thresholds fail (exit 99),
  # so every summary is available for the baseline comparison step.
  if ! k6 run --summary-export "${OUT_DIR}/${name}-summary.json" "tests/load/${script}"; then
    echo "::warning::k6 reported failures for ${script}" >&2
    status=1
  fi
done

echo "Load test summaries written to ${OUT_DIR}"
exit "$status"
