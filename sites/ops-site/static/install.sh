#!/bin/sh
# ops installer: detects OS and arch, downloads the binary, verifies its SHA-256, installs to ~/.local/bin.
# OPS_SOURCE=1 installs from source instead: clones github.com/vlerp/ops and runs it with Bun.
set -eu
BASE="${OPS_BASE:-https://ops.vlerp.dev}"
DEST="${OPS_INSTALL_DIR:-$HOME/.local/bin}"
fail() { echo "ops install: $*" >&2; exit 1; }
finish() {
  case ":$PATH:" in *":$DEST:"*) ;; *) echo "ops install: add $DEST to your PATH" ;; esac
  if [ -z "${OPS_NO_MCP:-}" ] && command -v claude >/dev/null 2>&1; then
    "$DEST/ops" mcp install
  else
    echo "ops install: next, give Claude Code the ops tools: ops mcp install"
  fi
}

# OPS_SOURCE=1: install from source instead (a git checkout run by Bun), to read or change how ops works.
if [ -n "${OPS_SOURCE:-}" ]; then
  SRC="${OPS_SRC:-$HOME/.ops/src}"
  REPO="${OPS_REPO:-https://github.com/vlerp/ops.git}"
  command -v git >/dev/null 2>&1 || fail "git is needed for a source install"
  command -v bun >/dev/null 2>&1 || fail "Bun is needed for a source install (https://bun.sh), or drop OPS_SOURCE for the binary"
  if [ -d "$SRC/.git" ]; then
    echo "ops install: updating $SRC"
    git -C "$SRC" pull -q --ff-only || fail "git pull failed in $SRC"
  else
    echo "ops install: cloning $REPO into $SRC"
    mkdir -p "$(dirname "$SRC")"
    git clone -q "$REPO" "$SRC" || fail "git clone failed"
  fi
  (cd "$SRC" && bun install --frozen-lockfile >/dev/null) || fail "bun install failed in $SRC"
  mkdir -p "$DEST"
  printf '#!/bin/sh\nexec bun "%s/src/ops.ts" "$@"\n' "$SRC" > "$DEST/ops"
  chmod +x "$DEST/ops"
  echo "ops install: installed $DEST/ops -> $SRC ($("$DEST/ops" version)); edit the code there, ops update pulls"
  finish
  exit 0
fi

os=$(uname -s); arch=$(uname -m)
case "$os" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) fail "unsupported OS $os (on Windows run install.ps1)" ;;
esac
case "$arch" in
  x86_64|amd64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) fail "unsupported CPU $arch" ;;
esac
# A shell under Rosetta reports x86_64 on Apple silicon; prefer the native build.
if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then arch=arm64; fi
[ "$os-$arch" = linux-arm64 ] && fail "no linux-arm64 build yet"

file="ops-$os-$arch"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
echo "ops install: downloading $file"
curl -fsSL "$BASE/dl/$file" -o "$tmp/$file" || fail "download failed"
curl -fsSL "$BASE/SHA256SUMS" -o "$tmp/SHA256SUMS" || fail "checksum download failed"
want=$(awk -v f="$file" '$2 == f { print $1 }' "$tmp/SHA256SUMS")
if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$tmp/$file" | awk '{print $1}')
else got=$(shasum -a 256 "$tmp/$file" | awk '{print $1}'); fi
[ -n "$want" ] && [ "$want" = "$got" ] || fail "checksum mismatch for $file"
echo "ops install: checksum ok"

mkdir -p "$DEST"
chmod +x "$tmp/$file"
if [ "$os" = darwin ] && command -v codesign >/dev/null 2>&1; then codesign --force -s - "$tmp/$file" >/dev/null 2>&1 || true; fi
mv "$tmp/$file" "$DEST/ops"
echo "ops install: installed $DEST/ops ($("$DEST/ops" version))"
finish
