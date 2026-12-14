#!/usr/bin/env bash
# Human-in-the-loop (HITL) 结构化复现脚本模板
# 复制本文件、修改下方步骤后运行；Agent 执行脚本，用户按提示操作并回填观测值。
#
# 用法：
#   bash hitl-loop.template.sh
#
# 辅助函数：
#   step "<操作指引>"              → 输出指引并等待用户按 Enter
#   capture VAR "<观测问题>"       → 读取用户输入并写入变量 VAR（注意：勿采集明文密钥）

set -euo pipefail

step() {
  printf '\n>>> %s\n' "$1"
  read -r -p "    [完成后按 Enter] " _
}

capture() {
  local var="$1" question="$2" answer
  printf '\n>>> %s\n' "$question"
  read -r -p "    > " answer
  printf -v "$var" '%s' "$answer"
}

# --- 按需修改以下复现步骤 -------------------------------------------------

step "打开目标页面或服务，并完成登录准备。"

capture ERRORED "触发目标操作后是否报错？(y/n)"

capture ERROR_MSG "粘贴脱敏后的报错信息（无报错填 none）："

# --- 按需修改以上复现步骤 -------------------------------------------------

printf '\n--- Captured ---\n'
printf 'ERRORED=%s\n' "$ERRORED"
printf 'ERROR_MSG=%s\n' "$ERROR_MSG"
