#!/bin/sh
# ops installer: detects OS and arch, downloads the binary, verifies its SHA-256, installs to ~/.local/bin.
set -eu
BASE="${OPS_BASE:-https://ops.vlerp.dev}"
DEST="${OPS_INSTALL_DIR:-$HOME/.local/bin}"
fail() { echo "ops install: $*" >&2; exit 1; }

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
case ":$PATH:" in *":$DEST:"*) ;; *) echo "ops install: add $DEST to your PATH" ;; esac
if [ -z "${OPS_NO_MCP:-}" ] && command -v claude >/dev/null 2>&1; then
  "$DEST/ops" mcp install
else
  echo "ops install: next, give Claude Code the ops tools: ops mcp install"
fi
