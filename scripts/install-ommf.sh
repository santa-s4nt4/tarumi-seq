#!/bin/bash
# Run from Terminal on macOS or Linux. All installed files belong to this user.
set -euo pipefail

staging=''
trap 'if [[ -n "$staging" ]]; then rm -rf "$staging"; fi' EXIT

main() {
  local root="${OMMF_INSTALL_DIR:-$HOME/tarumi-ommf}"
  local version=22.23.5 platform arch digest runtime helper script_dir=''
  local raw=https://raw.githubusercontent.com/santa-s4nt4/tarumi-seq/main/scripts

  mkdir -p "$root"
  root=$(cd "$root" && pwd)
  export OMMF_INSTALL_DIR="$root"

  if ! command -v npm >/dev/null || ! node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22 || a===22 && b>=12 ? 0 : 1)' 2>/dev/null; then
    case "$(uname -s)" in
      Darwin) platform=darwin ;;
      Linux) platform=linux ;;
      *) echo 'macOS / Linux で実行してください。Windows では PowerShell 版を使います。' >&2; return 1 ;;
    esac
    case "$(uname -m)" in
      arm64|aarch64) arch=arm64 ;;
      x86_64|amd64) arch=x64 ;;
      *) echo 'このCPUではNode.js 22.12以上とnpmを先に用意してください。' >&2; return 1 ;;
    esac
    case "$platform-$arch" in
      darwin-arm64) digest=e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d ;;
      darwin-x64)   digest=c53383238206b9ae4db23c5d8a63645e2e753bec8ab51a49cc81939aa64e9422 ;;
      linux-arm64)  digest=8bd3dc69eee8f3f226315a80d7d1d4faccf217a4c8fae500168ac2e38f3bdba3 ;;
      linux-x64)    digest=c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1 ;;
    esac
    local release="node-v$version-$platform-$arch"
    runtime="$root/.runtime/$release"
    if [[ ! -x "$runtime/bin/node" ]]; then
      echo "Node.js $version を準備しています…"
      mkdir -p "$root/.runtime"
      staging=$(mktemp -d "$root/.runtime/download.XXXXXX")
      curl -fLSs --retry 3 "https://nodejs.org/dist/v$version/$release.tar.gz" -o "$staging/node.tar.gz"
      (cd "$staging"
        if command -v sha256sum >/dev/null; then
          printf '%s  node.tar.gz\n' "$digest" | sha256sum -c -
        else
          printf '%s  node.tar.gz\n' "$digest" | shasum -a 256 -c -
        fi
        tar -xzf node.tar.gz
      )
      if [[ ! -x "$runtime/bin/node" ]]; then mv "$staging/$release" "$runtime"; fi
      rm -rf "$staging"
      staging=''
    fi
    export PATH="$runtime/bin:$PATH"
  fi

  if [[ -n "${BASH_SOURCE[0]:-}" ]]; then script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd); fi
  if [[ "${OMMF_UPDATE:-}" != 1 && -f "$root/app/scripts/install-ommf.mjs" ]]; then
    helper="$root/app/scripts/install-ommf.mjs"
  elif [[ "${OMMF_UPDATE:-}" != 1 && -n "$script_dir" && -f "$script_dir/install-ommf.mjs" ]]; then
    helper="$script_dir/install-ommf.mjs"
  else
    staging=$(mktemp -d)
    helper="$staging/install-ommf.mjs"
    curl -fLSs --retry 3 "$raw/install-ommf.mjs" -o "$helper"
  fi
  node "$helper"
}

main
