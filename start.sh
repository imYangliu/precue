#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT_DIR/backend"

echo "🚀 启动 PreCue 后端服务 (Apple Silicon MLX Whisper + 实时翻译)..."
echo "   服务地址: http://127.0.0.1:8765"
echo "   首次启动会自动下载 mlx-community/whisper-large-v3-turbo 权重并预热 GPU。"
echo "   按 Ctrl+C 停止服务。"
echo ""

exec uv run --python 3.12 python -m pansub.server
