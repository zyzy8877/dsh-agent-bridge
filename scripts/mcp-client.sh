#!/bin/sh
set -eu
base=$(CDPATH='' cd -P "$(dirname "$0")" && pwd)
export ELECTRON_RUN_AS_NODE=1
exec "${DSH_BRIDGE_EXECUTABLE:-/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness}" "$base/mcp-client.mjs" "$@"
