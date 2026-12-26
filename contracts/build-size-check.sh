#!/usr/bin/env bash
set -euo pipefail

# Size budget for the WebAssembly artifact (in bytes).
# Override with: MAX_WASM_SIZE=150000 bash build-size-check.sh
MAX_SIZE_BYTES=${MAX_WASM_SIZE:-100000}

# Candidate paths in preference order:
#   1. soroban-sdk 23+ output directory (wasm32v1-none)
#   2. Legacy output directory (wasm32-unknown-unknown)
CANDIDATES=(
  "target/wasm32v1-none/release/accountability_vault.wasm"
  "target/wasm32-unknown-unknown/release/accountability_vault.wasm"
)

WASM_PATH=""
for candidate in "${CANDIDATES[@]}"; do
  if [ -f "$candidate" ]; then
    WASM_PATH="$candidate"
    break
  fi
done

if [ -z "$WASM_PATH" ]; then
  echo "Error: Artifact not found. Tried:"
  for candidate in "${CANDIDATES[@]}"; do
    echo "  $candidate"
  done
  echo "Run 'stellar contract build' first."
  exit 1
fi

# wc -c is POSIX and works identically on Linux and macOS.
# The leading whitespace wc sometimes emits is stripped by the shell
# arithmetic below.
SIZE=$(wc -c < "$WASM_PATH")
# Trim any whitespace (macOS wc pads with spaces).
SIZE="${SIZE//[[:space:]]/}"

echo "Wasm artifact:  $WASM_PATH"
echo "Artifact size:  $SIZE bytes"
echo "Budget limit:   $MAX_SIZE_BYTES bytes"

if [ "$SIZE" -gt "$MAX_SIZE_BYTES" ]; then
  echo "Error: Contract size exceeds the size budget!"
  exit 1
fi

echo "Success: Contract size is within budget."
