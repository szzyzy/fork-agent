#!/usr/bin/env bash
set -euo pipefail

# ForkAgent 一键安装脚本（从 GitHub Releases 下载预编译单文件二进制）
# 用法: FORKAGENT_REPO=owner/fork-agent curl -fsSL https://raw.githubusercontent.com/owner/fork-agent/main/scripts/install.sh | bash

REPO="${FORKAGENT_REPO:-${FORKAGENT_GITHUB_REPO:-}}"
if [ -z "$REPO" ]; then
  echo "请通过环境变量指定 GitHub 仓库，例如: FORKAGENT_REPO=your-org/fork-agent bash install.sh" >&2
  exit 1
fi

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"

case "$OS" in
  darwin) PLATFORM="darwin" ;;
  linux)  PLATFORM="linux" ;;
  *)
    echo "暂不支持操作系统: $OS（Windows 请从 GitHub Releases 下载 forkagent-windows-x64.exe）" >&2
    exit 1
    ;;
esac

case "$ARCH" in
  arm64|aarch64) CPU="arm64" ;;
  x86_64|amd64)  CPU="x64" ;;
  *)
    echo "暂不支持 CPU 架构: $ARCH" >&2
    exit 1
    ;;
esac

if [ "$PLATFORM" = "linux" ] && [ "$CPU" = "arm64" ]; then
  echo "提示: Linux arm64 建议安装 Bun 后从源码编译 (bun run build)。" >&2
  exit 1
fi

ASSET="forkagent-${PLATFORM}-${CPU}"
INSTALL_DIR="${FORKAGENT_INSTALL_DIR:-$HOME/.forkagent/bin}"
mkdir -p "$INSTALL_DIR"

DOWNLOAD_URL="https://github.com/${REPO}/releases/latest/download/${ASSET}"
TMP_BIN="${INSTALL_DIR}/forkagent.tmp"
TARGET_BIN="${INSTALL_DIR}/forkagent"

echo "⬇ 正在从 GitHub Releases 下载 ${ASSET} (${REPO})..."
curl -fL --progress-bar "$DOWNLOAD_URL" -o "$TMP_BIN"
chmod +x "$TMP_BIN"
mv "$TMP_BIN" "$TARGET_BIN"

echo "✓ ForkAgent 已安装至: ${TARGET_BIN}"
if ! echo ":$PATH:" | grep -q ":${INSTALL_DIR}:"; then
  echo ""
  echo "请将以下行加入 ~/.zshrc 或 ~/.bashrc 后重开终端:"
  echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
fi
echo ""
echo "首次使用请运行配置向导:"
echo "  ${TARGET_BIN} --init"
