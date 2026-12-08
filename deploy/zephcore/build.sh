#!/usr/bin/env bash
# Builds ZephCore (MeshCore for Linux) for the radio HATs that ZephCore's own releases don't cover,
# from the presets in deploy/zephcore/boards: one aarch64 companion binary per preset, named the
# way ZephCore names its own (zephcore_linux_<preset>-companion-<commit>), with SHA256SUMS.
#
# Usage: build.sh ZEPHCORE_WORKSPACE OUT_DIR
#   ZEPHCORE_WORKSPACE is a west workspace of ZephCore at the release in deploy/native/zephcore.lock
#   (west init -l zephcore && west update), with the Zephyr Python requirements and an aarch64
#   gcc/g++ (/usr/bin/aarch64-linux-gnu-*) installed. CI: .github/workflows/zephcore-boards.yml.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
WS=$(cd "${1:?usage: build.sh ZEPHCORE_WORKSPACE OUT_DIR}" && pwd)
OUT=${2:?usage: build.sh ZEPHCORE_WORKSPACE OUT_DIR}
mkdir -p "$OUT" && OUT=$(cd "$OUT" && pwd)

# shellcheck source=../native/zephcore.lock
. "$HERE/../native/zephcore.lock"
commit=$(git -C "$WS/zephcore" rev-parse --short=7 HEAD)
[[ $commit == "$ZEPHCORE_COMMIT" ]] ||
  { echo "ZephCore is at $commit; zephcore.lock pins $ZEPHCORE_VERSION ($ZEPHCORE_COMMIT)" >&2; exit 1; }

cp "$HERE"/boards/* "$WS/zephcore/boards/linux_native/"
cd "$WS"
python3 zephcore/scripts/board_manifest.py check
for manifest in "$HERE"/boards/*.zephcore.yml; do
  preset=$(basename "$manifest" .zephcore.yml)
  echo "Building $preset (companion)"
  west build -b native_sim/native/64 zephcore --pristine -- \
    -DZEPHYR_TOOLCHAIN_VARIANT=cross-compile -DNATIVE_TARGET_HOST=aarch64 \
    -DCROSS_COMPILE=/usr/bin/aarch64-linux-gnu- \
    -DEXTRA_CONF_FILE="boards/linux_native/$preset.conf"
  cp build/zephyr/zephcore_native_linux.exe "$OUT/zephcore_linux_$preset-companion-$commit"
done
cd "$OUT" && sha256sum zephcore_linux_* | tee SHA256SUMS
