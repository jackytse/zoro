#!/usr/bin/env bash
# 发布产物上传：确保当前 tag 存在 release，并把文件上传为 release 附件。
#
# 用法: ci/upload-release.sh <文件...>
#
# 运行环境：
#   - CNB 流水线（内置 CNB_TOKEN / CNB_API_ENDPOINT / CNB_REPO_SLUG / CNB_BRANCH）；
#   - 本地调试时可通过环境变量自行提供上述四项（token 用个人访问令牌）。
#
# 设计说明：
#   - CNB 自建 Mac 节点不支持 docker image 插件（cnbcool/attachments 跑不了），
#     所以 Linux 与 mac 统一走 OpenAPI + curl，脚本对两端环境零依赖
#     （只需 curl + node + git，三端都已具备）；
#   - 附件同名时 overwrite=true 覆盖，重跑流水线幂等；
#   - release 已存在时直接复用（GET 404 才 POST 创建），重跑不会报冲突；
#   - 所有请求显式检查状态码并在失败时打印响应体：CI 日志里能直接看到
#     4xx/5xx 的原因，而不是 curl -f 静默退出码；
#   - 附件上传完会后尝试「更新清单 finalize」：从 release 附件里收集各平台
#     更新包的 .sig 签名，按通道生成更新清单，覆盖上传到**固定 tag
#     「updater-manifest」的 Release**（不存在则自动创建）——应用内 updater
#     分「正式版 / 预发布」双通道（见 src-tauri/src/updater.rs），端点分别为
#     https://cnb.cool/<repo>/-/releases/download/updater-manifest/latest.json（正式版）
#     https://cnb.cool/<repo>/-/releases/download/updater-manifest/latest-beta.json（预发布）。
#     每次发版覆盖同名附件即完成清单更新，客户端端点永不变化
#     （与 wocnb 的热更新链路同构；releases/download 附件地址匿名可下载）。
#   - 三平台流水线并行，但谁先 finalize 都不能发布残缺清单：覆盖上传前统一
#     经过 ci/build-manifest.mjs 的「发布关卡」——候选必须覆盖全部期望平台，
#     且版本不低于线上清单，否则只打 WARN 并保留线上完整清单。这样 mac 尚未
#     构建完时，所有平台用户看到的是「无更新」而非「缺平台报错」；三端签名
#     齐全后再一次性发布新版本。与 GitHub 侧共用同一脚本，逻辑不会漂移。
#
# 环境变量：
#   EXPECTED_PLATFORMS  逗号分隔的期望平台集合，默认
#                       linux-x86_64,darwin-aarch64,windows-x86_64；
#                       仅供将来有意下架某平台时覆盖，日常无需设置
#                       （详见 ci/build-manifest.mjs 头部注释）。
set -euo pipefail

API_BASE="${CNB_API_ENDPOINT:-https://api.cnb.cool}"
API_BASE="${API_BASE%/}"
REPO_SLUG="${CNB_REPO_SLUG:?缺少 CNB_REPO_SLUG（流水线内置，本地调试请自行导出）}"
TAG="${CNB_BRANCH:?缺少 CNB_BRANCH（tag_push 事件下即 tag 名）}"
AUTH_HEADER="Authorization: Bearer ${CNB_TOKEN:?缺少 CNB_TOKEN（流水线内置，本地调试请自行导出）}"
# OpenAPI 要求显式 JSON Accept，缺失时会返回 406
ACCEPT_HEADER="Accept: application/json"

# 共用脚本目录：Windows git-bash 下 node.exe 是原生程序，需把 POSIX 路径
# 转成 C:/ 形式（cygpath 只在 git-bash 存在，Linux/mac 上自动跳过）
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
command -v cygpath >/dev/null 2>&1 && SCRIPT_DIR="$(cygpath -m "$SCRIPT_DIR")"
MANIFEST_SCRIPT="$SCRIPT_DIR/build-manifest.mjs"

RELEASE_API="$API_BASE/$REPO_SLUG/-/releases"

# 临时响应文件：node 解析 JSON 时读这个文件，避免把长 JSON 塞进命令行参数
RESP_FILE="$(mktemp)"
trap 'rm -f "$RESP_FILE"' EXIT
# Windows git-bash 下 mktemp 给出 POSIX 风格路径（/tmp/xxx），而脚本里的
# node.exe 是 Windows 原生程序，会把它解析成 C:\tmp\xxx 导致 ENOENT；
# 用 cygpath -m 转成 C:/xxx 形式（正斜杠可安全嵌进 JS 字符串）。
command -v cygpath >/dev/null 2>&1 && RESP_FILE="$(cygpath -m "$RESP_FILE")"

# 非 2xx 时打印状态码与响应体并退出——CI 日志里能直接定位原因
die_on_http_error() {
  local code="$1" what="$2"
  if [[ ! "$code" =~ ^2 ]]; then
    echo "✗ ${what} 失败（HTTP ${code}），响应：" >&2
    cat "$RESP_FILE" >&2
    echo "" >&2
    exit 1
  fi
}

# ---------- 1. 确保 release 存在（已存在则复用，不存在则创建） ----------
ensure_release() {
  local code
  code="$(curl -s --retry 5 --retry-all-errors --retry-delay 2 -o "$RESP_FILE" -w '%{http_code}' -H "$AUTH_HEADER" -H "$ACCEPT_HEADER" "$RELEASE_API/tags/$TAG")"

  if [[ "$code" == "200" ]]; then
    RELEASE_ID="$(node -p "JSON.parse(require('fs').readFileSync('$RESP_FILE')).id")"
    echo "✓ release 已存在（id=${RELEASE_ID}），直接复用"
    return
  fi

  # 404 = 该 tag 还没有 release，走创建；其余状态码才是真正的错误
  if [[ "$code" != "404" ]]; then
    die_on_http_error "$code" "查询 release"
  fi

  # 创建 release：标题即 tag 名，置为最新版本；描述给一个可编辑的兜底文案
  local body
  body=$(node -e '
    const tag = process.argv[1];
    process.stdout.write(JSON.stringify({
      tag_name: tag,
      name: tag,
      body: "## " + tag + "\n\n正式发布版本。变更内容详见仓库提交历史；安装包见下方 Assets。",
      make_latest: "true",
      draft: false,
      prerelease: false,
    }));
  ' "$TAG")
  code="$(curl -s --retry 5 --retry-all-errors --retry-delay 2 -o "$RESP_FILE" -w '%{http_code}' -X POST \
    -H "$AUTH_HEADER" -H "$ACCEPT_HEADER" -H "Content-Type: application/json" \
    -d "$body" "$RELEASE_API")"
  die_on_http_error "$code" "创建 release"
  RELEASE_ID="$(node -p "JSON.parse(require('fs').readFileSync('$RESP_FILE')).id")"
  echo "✓ release 已创建（id=${RELEASE_ID}）"
}

# ---------- 2. 上传单个附件（同名覆盖，幂等） ----------
upload_asset() {
  local file="$1"
  local name size
  name="$(basename "$file")"

  # 兼容 GNU stat（Linux 容器）与 BSD stat（macOS 宿主机）
  if stat -c%s "$file" >/dev/null 2>&1; then
    size="$(stat -c%s "$file")"
  else
    size="$(stat -f%z "$file")"
  fi

  # 2.1 申请预签名上传地址
  local payload code
  payload=$(node -e '
    process.stdout.write(JSON.stringify({
      asset_name: process.argv[1],
      size: Number(process.argv[2]),
      overwrite: true,
    }));
  ' "${name}" "${size}")
  code="$(curl -s --retry 5 --retry-all-errors --retry-delay 2 -o "$RESP_FILE" -w '%{http_code}' -X POST \
    -H "$AUTH_HEADER" -H "$ACCEPT_HEADER" -H "Content-Type: application/json" \
    -d "$payload" "$RELEASE_API/$RELEASE_ID/asset-upload-url")"
  die_on_http_error "$code" "申请上传地址（${name}）"

  local upload_url verify_url
  upload_url="$(node -p "JSON.parse(require('fs').readFileSync('$RESP_FILE')).upload_url")"
  verify_url="$(node -p "JSON.parse(require('fs').readFileSync('$RESP_FILE')).verify_url")"

  # 2.2 预签名地址直传文件（无需鉴权头）；失败打印状态码便于排查代理/网络问题
  code="$(curl -s --retry 5 --retry-all-errors --retry-delay 2 -o "$RESP_FILE" -w '%{http_code}' -X PUT --upload-file "$file" "$upload_url")"
  die_on_http_error "$code" "上传附件（${name}）"

  # 2.3 确认上传（verify_url 即确认端点，带鉴权调一次即入库）
  code="$(curl -s --retry 5 --retry-all-errors --retry-delay 2 -o "$RESP_FILE" -w '%{http_code}' -X POST -H "$AUTH_HEADER" -H "$ACCEPT_HEADER" "$verify_url")"
  die_on_http_error "$code" "确认上传（${name}）"

  echo "✓ 附件已上传: ${name} ($(( size / 1024 / 1024 ))M)"
}

# ---------- 主流程 ----------
if [[ $# -eq 0 ]]; then
  echo "用法: $0 <要上传的文件...>" >&2
  exit 1
fi

ensure_release
for f in "$@"; do
  [[ -f "$f" ]] || { echo "附件不存在: $f" >&2; exit 1; }
  upload_asset "$f"
done

echo "✓ 全部附件上传完成: https://cnb.cool/$REPO_SLUG/-/releases/tag/$TAG"

# ---------- 更新清单 finalize：关卡通过后覆盖上传到 updater-manifest ----------
# 说明见文件头部；任何失败只 WARN 不阻塞——发布主链路（release 附件）已完成，
# 更新清单是增强能力，不能因为它把整条发布流水线判红。
finalize_updater_manifest() {
  # ---- 1. 下载本 release 全部附件里的 .sig 签名文件 ----
  local SIG_DIR
  SIG_DIR="$(mktemp -d)"
  # Windows git-bash：node.exe 是原生程序，会把 POSIX 路径 /tmp/... 解析成
  # C:\tmp\...（与 git-bash 的 /tmp 不是同一目录）；统一转成 C:/ 形式，
  # git-bash 工具链（curl/cp/git）同样接受该形式，三端通用
  command -v cygpath >/dev/null 2>&1 && SIG_DIR="$(cygpath -m "$SIG_DIR")"
  local code
  code="$(curl -s --retry 5 --retry-all-errors --retry-delay 2 -o "$RESP_FILE" -w '%{http_code}' -H "$AUTH_HEADER" -H "$ACCEPT_HEADER" "$RELEASE_API/$RELEASE_ID")"
  if [[ ! "$code" =~ ^2 ]]; then
    echo "WARN: finalize 跳过（读取 release 附件列表失败 HTTP $code）" >&2
    rm -rf "$SIG_DIR"; return 0
  fi
  node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    for (const a of (r.assets || [])) {
      if (a.path && a.path.endsWith(".sig")) console.log(a.path);
    }
  ' "$RESP_FILE" > "$SIG_DIR/list.txt"

  local count=0
  while IFS= read -r p; do
    [[ -z "$p" ]] && continue
    # 附件下载走 api.cnb.cool 域名（响应里给的就是该域名），需带鉴权头；
    # -L 跟随重定向：该接口会 302 跳到 asset.cnb.cool 的预签名地址
    if curl -sL --retry 5 --retry-all-errors --retry-delay 2 -o "$SIG_DIR/$(basename "$p")" -w '%{http_code}' -H "$AUTH_HEADER" \
        "$API_BASE$p" | grep -q '^2'; then
      count=$((count + 1))
    fi
  done < "$SIG_DIR/list.txt"
  echo "finalize: 下载到 $count 个签名文件"

  # ---- 2. 组装候选清单（与 GitHub 侧共用 ci/build-manifest.mjs） ----
  # URL 统一写 cnb.cool 域名：匿名可下载（api.cnb.cool 需 token，客户端没有）。
  # 通道规则（与 src-tauri/src/updater.rs 的通道端点对应）：
  #   - 正式版通道 → latest.json
  #   - 预发布通道 → latest-beta.json
  #   - 正式 tag（vX.Y.Z）：两个清单都写成本 release——预发布用户在 semver
  #     下只会「升」到更高的正式版，不会被动回退；
  #   - 预发布 tag（含连字符，如 v0.1.6-beta.1）：只写预发布清单，
  #     避免预发布版本污染正式版通道。
  local OUT="$SIG_DIR/release-meta.json"
  if ! node "$MANIFEST_SCRIPT" assemble \
      --sigs-dir "$SIG_DIR" --tag "$TAG" --url-mode cnb --repo-slug "$REPO_SLUG" --out "$OUT"; then
    echo "WARN: finalize 跳过（更新清单组装失败）" >&2
    rm -rf "$SIG_DIR"; return 0
  fi
  if [[ "$(node -p "Object.keys(JSON.parse(require('fs').readFileSync('$OUT')).platforms).length")" -eq 0 ]]; then
    echo "WARN: finalize 跳过（无任何平台更新包，通常意味着签名密钥未配置或打包失败）" >&2
    rm -rf "$SIG_DIR"; return 0
  fi

  # ---- 3. 发布关卡：完整性 + 版本单调（线上清单匿名可下载） ----
  # 分别取两个通道的线上清单做比较。下载失败（非 404）一律保守跳过，
  # 避免网络抖动时用候选清单贸然覆盖一份可能更新的线上清单。
  local MANIFEST_BASE="https://cnb.cool/$REPO_SLUG/-/releases/download/updater-manifest"
  local FETCH_STATE="absent" FETCH_FILE=""
  fetch_current_manifest() {
    local name="$1" dest="$SIG_DIR/current-$1" http
    FETCH_FILE="$dest"
    http="$(curl -sL --retry 3 --retry-all-errors --retry-delay 2 -o "$dest" -w '%{http_code}' \
      "$MANIFEST_BASE/$name" || true)"
    if [[ "$http" == "200" ]] && node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$dest" 2>/dev/null; then
      FETCH_STATE="ok"
    elif [[ "$http" == "404" ]]; then
      FETCH_STATE="absent"
    else
      FETCH_STATE="error"
    fi
  }

  fetch_current_manifest "latest.json"
  local STATE_STABLE="$FETCH_STATE" FILE_STABLE="$FETCH_FILE"
  fetch_current_manifest "latest-beta.json"
  local STATE_BETA="$FETCH_STATE" FILE_BETA="$FETCH_FILE"

  if [[ "$STATE_STABLE" == "error" || "$STATE_BETA" == "error" ]]; then
    echo "WARN: finalize 跳过（读取线上清单失败：stable=$STATE_STABLE beta=$STATE_BETA，保守不覆盖）" >&2
    rm -rf "$SIG_DIR"; return 0
  fi

  # gate 退出码：0 = 允许发布，10 = 策略拒绝，其它 = 脚本错误
  gate_candidate() {
    if [[ "$1" == "ok" ]]; then
      node "$MANIFEST_SCRIPT" gate --candidate "$OUT" --current "$2" --tag "$TAG"
    else
      node "$MANIFEST_SCRIPT" gate --candidate "$OUT" --tag "$TAG"
    fi
  }

  local IS_PRERELEASE="false" PASS_STABLE="false" PASS_BETA="false" rc=0
  [[ "$TAG" == *-* ]] && IS_PRERELEASE="true"

  if [[ "$IS_PRERELEASE" == "true" ]]; then
    echo "INFO: 预发布 tag，stable 通道不参与发布"
  elif gate_candidate "$STATE_STABLE" "$FILE_STABLE"; then
    PASS_STABLE="true"
  else
    rc=$?
    if [[ "$rc" -ne 10 ]]; then
      echo "WARN: finalize 跳过（stable 关卡脚本错误，exit=$rc）" >&2
      rm -rf "$SIG_DIR"; return 0
    fi
    echo "INFO: stable 通道未通过发布关卡，保留线上清单（tag=$TAG）"
  fi

  if gate_candidate "$STATE_BETA" "$FILE_BETA"; then
    PASS_BETA="true"
  else
    rc=$?
    if [[ "$rc" -ne 10 ]]; then
      echo "WARN: finalize 跳过（beta 关卡脚本错误，exit=$rc）" >&2
      rm -rf "$SIG_DIR"; return 0
    fi
    echo "INFO: beta 通道未通过发布关卡，保留线上清单（tag=$TAG）"
  fi

  # 两个通道都没通过 → 完全不碰线上清单（残缺清单绝不发布）
  if [[ "$PASS_STABLE" == "false" && "$PASS_BETA" == "false" ]]; then
    echo "WARN: finalize 结束——无通道通过发布关卡，线上清单保持原样（tag=$TAG）" >&2
    rm -rf "$SIG_DIR"; return 0
  fi

  # ---- 4. 确保 updater-manifest release 存在（幂等） ----
  # 清单附件化：固定 tag 的 Release 充当「latest」角色，每次发版 overwrite
  # 上传同名附件；客户端端点 /-/releases/download/updater-manifest/<清单名>
  # 永不变化且匿名可下载。
  local UPDATER_TAG="updater-manifest"
  code="$(curl -s --retry 5 --retry-all-errors --retry-delay 2 -o "$RESP_FILE" -w '%{http_code}' -H "$AUTH_HEADER" -H "$ACCEPT_HEADER" "$RELEASE_API/tags/$UPDATER_TAG")"
  if [[ "$code" == "200" ]]; then
    RELEASE_ID="$(node -p "JSON.parse(require('fs').readFileSync('$RESP_FILE')).id")"
    echo "✓ updater-manifest release 已存在（id=${RELEASE_ID}），覆盖上传"
  elif [[ "$code" == "404" ]]; then
    # 首次发布：创建清单承载 Release（tag 不存在时 CNB 会随 release 自动建 tag）。
    # make_latest=false 避免清单 Release 抢走仓库「最新发布」入口；
    # prerelease=false 保持正式身份（它不是预发布，只是清单载体）
    local body
    body='{"tag_name":"updater-manifest","name":"updater-manifest","body":"应用内热更新清单（CI 自动维护，请勿手动编辑）。latest.json = 正式版通道；latest-beta.json = 预发布通道。","make_latest":"false","draft":false,"prerelease":false}'
    code="$(curl -s --retry 5 --retry-all-errors --retry-delay 2 -o "$RESP_FILE" -w '%{http_code}' -X POST \
      -H "$AUTH_HEADER" -H "$ACCEPT_HEADER" -H "Content-Type: application/json" \
      -d "$body" "$RELEASE_API")"
    if [[ ! "$code" =~ ^2 ]]; then
      echo "WARN: finalize 跳过（创建 updater-manifest release 失败 HTTP $code）" >&2
      cat "$RESP_FILE" >&2 || true
      rm -rf "$SIG_DIR"; return 0
    fi
    RELEASE_ID="$(node -p "JSON.parse(require('fs').readFileSync('$RESP_FILE')).id")"
    echo "✓ updater-manifest release 已创建（id=${RELEASE_ID}）"
  else
    echo "WARN: finalize 跳过（查询 updater-manifest release 失败 HTTP $code）" >&2
    rm -rf "$SIG_DIR"; return 0
  fi

  # ---- 5. 仅上传通过关卡的通道（附件名固定，端点不变） ----
  # overwrite=true：同名附件覆盖（upload_asset 内部已处理），重跑流水线幂等。
  if [[ "$IS_PRERELEASE" == "true" ]]; then
    if [[ "$PASS_BETA" == "true" ]]; then
      cp "$OUT" "$SIG_DIR/latest-beta.json"
      upload_asset "$SIG_DIR/latest-beta.json"
    fi
    echo "（预发布 tag：正式通道清单保持不变）"
  else
    if [[ "$PASS_STABLE" == "true" ]]; then
      cp "$OUT" "$SIG_DIR/latest.json"
      upload_asset "$SIG_DIR/latest.json"
    fi
    if [[ "$PASS_BETA" == "true" ]]; then
      cp "$OUT" "$SIG_DIR/latest-beta.json"
      upload_asset "$SIG_DIR/latest-beta.json"
    fi
  fi

  echo "✓ 更新清单已发布（仅通过关卡的通道）:"
  echo "    正式版: https://cnb.cool/$REPO_SLUG/-/releases/download/updater-manifest/latest.json"
  echo "    预发布: https://cnb.cool/$REPO_SLUG/-/releases/download/updater-manifest/latest-beta.json"
  rm -rf "$SIG_DIR"
}

finalize_updater_manifest
