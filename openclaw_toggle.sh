#!/usr/bin/env bash
set -euo pipefail

OPENCLAW_BIN="${OPENCLAW_BIN:-openclaw}"
DASHBOARD_NO_OPEN="${OPENCLAW_DASHBOARD_NO_OPEN:-0}"

health_ok() {
  "$OPENCLAW_BIN" health --json >/dev/null 2>&1
}

ask_yes_no() {
  local prompt="$1"
  local reply
  read -r -p "$prompt [y/N]: " reply || true
  case "${reply:-}" in
    y|Y|yes|YES) return 0 ;;
    *) return 1 ;;
  esac
}

wait_until_healthy() {
  local timeout_sec="${1:-45}"
  local i
  for ((i=1; i<=timeout_sec; i++)); do
    if health_ok; then
      return 0
    fi
    sleep 1
  done
  return 1
}

start_gateway() {
  echo "[INFO] 正在确保 OpenClaw 网关服务已安装..."
  "$OPENCLAW_BIN" gateway install >/dev/null 2>&1 || true

  echo "[INFO] 正在通过服务方式启动 OpenClaw..."
  "$OPENCLAW_BIN" gateway start >/dev/null 2>&1 || true

  if wait_until_healthy 45; then
    return 0
  fi

  echo "[ERROR] OpenClaw 启动失败。可执行诊断：$OPENCLAW_BIN gateway status --json"
  return 1
}

stop_gateway() {
  echo "[INFO] 正在关闭 OpenClaw..."

  "$OPENCLAW_BIN" gateway stop >/dev/null 2>&1 || true

  local i
  for ((i=1; i<=20; i++)); do
    if ! health_ok; then
      return 0
    fi
    sleep 1
  done

  echo "[WARN] 关闭命令执行后仍可连通，请手动检查：$OPENCLAW_BIN gateway status"
  return 1

}

open_dashboard() {
  echo "[INFO] 正在跳转 OpenClaw 控制台..."
  if [[ "$DASHBOARD_NO_OPEN" == "1" ]]; then
    "$OPENCLAW_BIN" dashboard --no-open
  else
    "$OPENCLAW_BIN" dashboard
  fi
}

main() {
  if health_ok; then
    echo "OpenClaw 当前状态：已开启"
    if ask_yes_no "是否关闭"; then
      if stop_gateway; then
        echo "[OK] OpenClaw 已关闭"
      else
        echo "[ERROR] OpenClaw 关闭可能不完整"
        exit 1
      fi
    else
      echo "[INFO] 已取消，不做任何操作"
    fi
  else
    echo "OpenClaw 当前状态：已关闭"
    if ask_yes_no "是否开启"; then
      if start_gateway; then
        echo "[OK] OpenClaw 已开启"
        open_dashboard
      else
        exit 1
      fi
    else
      echo "[INFO] 已取消，不做任何操作"
    fi
  fi
}

main "$@"
