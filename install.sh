#!/bin/sh
# mcp2cli installer — POSIX sh, no bashisms.
#
# Downloads the mcp2cli binary for this OS/architecture from GitHub
# Releases, verifies its SHA-256 checksum against checksums.txt (when the
# file and a checksum tool are available), and installs it as "mcp2cli".
# Never uses sudo and never edits shell rc files; it only prints a PATH
# hint when the install directory is not already on PATH.
#
# Usage: sh install.sh [--version VERSION] [--install-dir DIR] [--help]
#
# Environment:
#   MCP2CLI_VERSION            Release to install (e.g. 0.2.0 or v0.2.0).
#                              Default: latest release.
#   MCP2CLI_REPO               GitHub repo "owner/name".
#                              Default: Yashwanth-1412/mcp2cli
#   MCP2CLI_RELEASE_BASE_URL   Release download base URL.
#                              Default: https://github.com/$MCP2CLI_REPO/releases
#                              A file:// URL to a local release tree works too.
#   MCP2CLI_INSTALL_DIR        Install directory. Default: ~/.local/bin
#
# Flags override the matching environment variables. See --help.

set -eu

usage() {
  cat <<'EOF'
Usage: install.sh [--version VERSION] [--install-dir DIR] [--help]

Download the mcp2cli release binary for this OS/architecture from GitHub
Releases, verify its SHA-256 checksum (when checksums.txt and a checksum
tool are available), and install it as "mcp2cli" in the install directory.
No sudo is used and rc files are never edited; a PATH hint is printed
instead when needed.

Options:
  --version VERSION    Release version to install, with or without a leading
                       "v" (e.g. 0.2.0 or v0.2.0). Default: latest release.
                       Env: MCP2CLI_VERSION
  --install-dir DIR    Directory to install into. Default: ~/.local/bin
                       Env: MCP2CLI_INSTALL_DIR
  -h, --help           Print this help and exit.

Environment:
  MCP2CLI_VERSION            As above.
  MCP2CLI_REPO               GitHub repo "owner/name".
                             Default: Yashwanth-1412/mcp2cli
  MCP2CLI_RELEASE_BASE_URL   Base URL for release downloads.
                             Default: https://github.com/$MCP2CLI_REPO/releases
                             A file:// URL pointing at a local release tree
                             (containing latest/download/... or
                             download/<version>/...) also works.
  MCP2CLI_INSTALL_DIR        As above.

Examples:
  sh install.sh
  sh install.sh --version 0.2.0
  MCP2CLI_VERSION=0.2.0 MCP2CLI_INSTALL_DIR="$HOME/bin" sh install.sh
EOF
}

# --- configuration (environment defaults; flags below override) ----------

VERSION=${MCP2CLI_VERSION:-}
REPO=${MCP2CLI_REPO:-Yashwanth-1412/mcp2cli}
BASE_URL=${MCP2CLI_RELEASE_BASE_URL:-https://github.com/$REPO/releases}
INSTALL_DIR=${MCP2CLI_INSTALL_DIR:-$HOME/.local/bin}

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --version)
      if [ $# -lt 2 ]; then
        echo "mcp2cli: --version requires an argument" >&2
        usage >&2
        exit 1
      fi
      shift
      VERSION=$1
      ;;
    --version=*)
      VERSION=${1#--version=}
      if [ -z "$VERSION" ]; then
        echo "mcp2cli: --version requires a non-empty argument" >&2
        usage >&2
        exit 1
      fi
      ;;
    --install-dir)
      if [ $# -lt 2 ]; then
        echo "mcp2cli: --install-dir requires an argument" >&2
        usage >&2
        exit 1
      fi
      shift
      INSTALL_DIR=$1
      ;;
    --install-dir=*)
      INSTALL_DIR=${1#--install-dir=}
      if [ -z "$INSTALL_DIR" ]; then
        echo "mcp2cli: --install-dir requires a non-empty argument" >&2
        usage >&2
        exit 1
      fi
      ;;
    *)
      echo "mcp2cli: unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
  shift
done

# Expand a leading ~/ in the install dir (shells only expand it unquoted).
case "$INSTALL_DIR" in
  "~") INSTALL_DIR=$HOME ;;
  "~/"*) INSTALL_DIR="$HOME/${INSTALL_DIR#~/}" ;;
esac

# Strip trailing slashes so URL construction below is exact.
while [ "${BASE_URL%/}" != "$BASE_URL" ]; do
  BASE_URL=${BASE_URL%/}
done

# Normalize the version to have a leading "v" (0.2.0 -> v0.2.0).
if [ -n "$VERSION" ]; then
  case "$VERSION" in
    v*) ;;
    *) VERSION="v$VERSION" ;;
  esac
fi

# --- detect OS and architecture -------------------------------------------

OS_RAW=$(uname -s)

case "$OS_RAW" in
  Darwin)
    OS=darwin
    ;;
  Linux)
    OS=linux
    ;;
  *MINGW*|*MSYS*|*CYGWIN*|Windows_NT)
    cat >&2 <<EOF
mcp2cli: install.sh does not run on Windows ($OS_RAW).
Install instead with npm:
  npm install -g @yashwanth-1412/mcp2cli
or download mcp2cli-windows-x64.exe from the releases page with PowerShell
and verify it against checksums.txt:
  \$exe = "$BASE_URL/latest/download/mcp2cli-windows-x64.exe"
  Invoke-WebRequest \$exe -OutFile mcp2cli-windows-x64.exe
EOF
    exit 1
    ;;
  *)
    echo "mcp2cli: unsupported operating system: $OS_RAW" >&2
    echo "mcp2cli: supported platforms are macOS (Darwin) and Linux; on Windows use npm (npm install -g @yashwanth-1412/mcp2cli)." >&2
    exit 1
    ;;
esac

ARCH_RAW=$(uname -m)

case "$ARCH_RAW" in
  arm64|aarch64)
    ARCH=arm64
    ;;
  x86_64|amd64)
    ARCH=x64
    ;;
  *)
    echo "mcp2cli: unsupported architecture: $ARCH_RAW (expected arm64/aarch64 or x86_64/amd64)" >&2
    exit 1
    ;;
esac

ASSET="mcp2cli-$OS-$ARCH"

if [ -n "$VERSION" ]; then
  DOWNLOAD_BASE="$BASE_URL/download/$VERSION"
else
  DOWNLOAD_BASE="$BASE_URL/latest/download"
fi
ASSET_URL="$DOWNLOAD_BASE/$ASSET"
CHECKSUMS_URL="$DOWNLOAD_BASE/checksums.txt"

# --- downloader ------------------------------------------------------------

if command -v curl >/dev/null 2>&1; then
  DOWNLOADER=curl
elif command -v wget >/dev/null 2>&1; then
  DOWNLOADER=wget
else
  echo "mcp2cli: neither curl nor wget was found; install one of them and try again." >&2
  exit 1
fi

download() {
  # download <url> <dest>
  case "$DOWNLOADER" in
    curl) curl -fsSL -o "$2" "$1" ;;
    wget) wget -q -O "$2" "$1" ;;
  esac
}

# --- temporary workspace ---------------------------------------------------

TMP_WORK=$(mktemp -d "${TMPDIR:-/tmp}/mcp2cli-install.XXXXXX")

cleanup() {
  rm -rf "$TMP_WORK"
}

trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

# --- download the binary ---------------------------------------------------

BINARY_PATH="$TMP_WORK/$ASSET"

echo "Downloading $ASSET_URL"
if ! download "$ASSET_URL" "$BINARY_PATH"; then
  echo "mcp2cli: failed to download $ASSET_URL" >&2
  echo "mcp2cli: check the version (MCP2CLI_VERSION / --version) and repo (MCP2CLI_REPO / MCP2CLI_RELEASE_BASE_URL), then try again." >&2
  exit 1
fi

# --- verify checksum (best-effort fetch, strict when available) -----------

CHECKSUMS_PATH="$TMP_WORK/checksums.txt"
HASH_TOOL=""

if command -v sha256sum >/dev/null 2>&1; then
  HASH_TOOL=sha256sum
elif command -v shasum >/dev/null 2>&1; then
  HASH_TOOL=shasum
fi

if ! download "$CHECKSUMS_URL" "$CHECKSUMS_PATH" 2>/dev/null; then
  echo "mcp2cli: warning: could not download checksums.txt ($CHECKSUMS_URL); skipping checksum verification." >&2
elif [ -z "$HASH_TOOL" ]; then
  echo "mcp2cli: warning: no sha256sum or shasum found; skipping checksum verification." >&2
else
  EXPECTED=$(awk -v asset="$ASSET" '
    {
      name = $2
      if (substr(name, 1, 1) == "*") name = substr(name, 2)
      if (name == asset) { print $1; exit }
    }' "$CHECKSUMS_PATH")

  if [ -z "$EXPECTED" ]; then
    echo "mcp2cli: error: no checksum entry for $ASSET in checksums.txt; refusing to install unverified binary." >&2
    exit 1
  fi

  case "$HASH_TOOL" in
    sha256sum) ACTUAL=$(sha256sum "$BINARY_PATH" | awk '{print $1}') ;;
    shasum) ACTUAL=$(shasum -a 256 "$BINARY_PATH" | awk '{print $1}') ;;
  esac

  if [ "$ACTUAL" != "$EXPECTED" ]; then
    echo "mcp2cli: error: checksum mismatch for $ASSET" >&2
    echo "mcp2cli:   expected (checksums.txt): $EXPECTED" >&2
    echo "mcp2cli:   actual   (downloaded):    $ACTUAL" >&2
    echo "mcp2cli: refusing to install." >&2
    exit 1
  fi

  echo "Verified sha256 checksum for $ASSET"
fi

# --- install ---------------------------------------------------------------

if ! mkdir -p "$INSTALL_DIR"; then
  echo "mcp2cli: error: could not create install directory: $INSTALL_DIR" >&2
  echo "mcp2cli: hint: choose a writable directory with MCP2CLI_INSTALL_DIR or --install-dir (this installer never uses sudo)." >&2
  exit 1
fi

if [ ! -w "$INSTALL_DIR" ]; then
  echo "mcp2cli: error: install directory is not writable: $INSTALL_DIR" >&2
  echo "mcp2cli: hint: choose a writable directory with MCP2CLI_INSTALL_DIR or --install-dir (this installer never uses sudo)." >&2
  exit 1
fi

cp "$BINARY_PATH" "$INSTALL_DIR/mcp2cli"
chmod +x "$INSTALL_DIR/mcp2cli"

if [ "$OS" = darwin ]; then
  xattr -d com.apple.quarantine "$INSTALL_DIR/mcp2cli" 2>/dev/null || true
fi

# --- post-install check ----------------------------------------------------

if ! INSTALLED_VERSION=$("$INSTALL_DIR/mcp2cli" --version); then
  echo "mcp2cli: error: installed binary does not run: $INSTALL_DIR/mcp2cli --version" >&2
  echo "mcp2cli: the file was left at $INSTALL_DIR/mcp2cli; remove it and reinstall, or pick another --install-dir." >&2
  exit 1
fi

printf 'Installed mcp2cli to %s\n' "$INSTALL_DIR/mcp2cli"
if [ -n "$INSTALLED_VERSION" ]; then
  printf 'Version output (%s --version): %s\n' "$INSTALL_DIR/mcp2cli" "$INSTALLED_VERSION"
fi

# --- PATH hint (print only; never edit rc files) --------------------------

case ":${PATH:-}:" in
  *":$INSTALL_DIR:"*)
    ;;
  *)
    echo ""
    echo "$INSTALL_DIR is not in your PATH."
    echo "Add it (this installer does not edit your rc files), then restart your shell:"
    echo "  export PATH=\"$INSTALL_DIR:\$PATH\"  # ~/.zshrc (zsh)"
    echo "  export PATH=\"$INSTALL_DIR:\$PATH\"  # ~/.bashrc (bash)"
    ;;
esac
