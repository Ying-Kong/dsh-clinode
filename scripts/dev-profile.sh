#!/usr/bin/env bash
# Build a throwaway DSH home whose `clinode` profile points at this checkout.
#
# Why this exists: the agent sandbox mounts the real $HOME (~/.dsh) read-only,
# and `dsh plugin` installs through pnpm, which needs a writable store. This
# script assembles the same profile shape by hand — bundle list in package.json,
# resolvable node_modules — so the launcher boots it exactly like a real one.
#
# The real install for a person is:
#   dsh plugin --profile clinode add <this package>
# and this script is only the development stand-in for that step.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEV="${CLINODE_DEV_HOME:-${ROOT}/.dev/home}"
PROFILE="${DEV}/profiles/clinode"

# Where the dsh installation lives. Never bake in a machine-specific prefix:
# take $DSH_PKG when given, otherwise derive it from the global npm root, and
# fall back to the launcher's own location.
find_dsh_pkg() {
  if [[ -n "${DSH_PKG:-}" ]]; then printf '%s\n' "${DSH_PKG}"; return 0; fi
  local candidate
  candidate="$(npm root -g 2>/dev/null || true)/@deepseek-ai/dsh"
  if [[ -d "${candidate}/node_modules/@deepseek-ai/dsh-base" ]]; then
    printf '%s\n' "${candidate}"; return 0
  fi
  local launcher
  launcher="$(command -v dsh 2>/dev/null || true)"
  if [[ -n "${launcher}" ]]; then
    # <prefix>/bin/dsh -> <prefix>/lib/node_modules/@deepseek-ai/dsh
    candidate="$(cd "$(dirname "$(readlink -f "${launcher}")")/.." 2>/dev/null && pwd)/lib/node_modules/@deepseek-ai/dsh"
    if [[ -d "${candidate}/node_modules/@deepseek-ai/dsh-base" ]]; then
      printf '%s\n' "${candidate}"; return 0
    fi
  fi
  return 1
}

if ! DSH_PKG="$(find_dsh_pkg)"; then
  cat >&2 <<'MSG'
dev-profile: 找不到 dsh 的安装目录（其中应含 node_modules/@deepseek-ai/dsh-base）。
请显式指定，例如：
  DSH_PKG="$(npm root -g)/@deepseek-ai/dsh" bash scripts/dev-profile.sh
MSG
  exit 1
fi

mkdir -p "${PROFILE}/node_modules"

# Every @deepseek-ai/* bundle and service resolves from the installation.
ln -sfn "${DSH_PKG}/node_modules/@deepseek-ai" "${PROFILE}/node_modules/@deepseek-ai"
# This checkout stands in for the package `dsh plugin` would have installed.
ln -sfn "${ROOT}" "${PROFILE}/node_modules/dsh-clinode"

cat > "${PROFILE}/package.json" <<'JSON'
{
  "name": "dsh-profile-clinode",
  "private": true,
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "dsh-clinode"
      ]
    }
  }
}
JSON

cat > "${PROFILE}/cordis.yml" <<'YAML'
# dsh profile root — an empty entry list. The tree is composed from the bundle
# patches in package.json's dsh.profile.bundles, then cordis.patch.yml.
[]
YAML

# The provider key lives in the real home; link it so interactive runs can
# authenticate without copying a secret into the workspace.
if [[ -f "${HOME}/.dsh/.credentials.yaml" ]]; then
  ln -sfn "${HOME}/.dsh/.credentials.yaml" "${DEV}/.credentials.yaml"
fi

echo "dev profile ready: ${PROFILE}"
echo "run it with: DSH_HOME=${DEV} dsh clinode"
