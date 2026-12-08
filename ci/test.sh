#!/usr/bin/env bash
# 质量门禁：清单关卡单测 + 前端生产构建 + 类型检查 + Rust 单元测试。
#
# 顺序：node 测试不依赖产物，放最前面快速失败；`tauri::generate_context!`
# 在编译期就会读 frontendDist（../dist），所以前端构建必须先于 cargo。
#
# 对应本地检查链：
#   node --test          = ci/build-manifest.test.mjs（清单完整性 / 版本单调 /
#                          同版本补齐 / 预发布 semver / EXPECTED_PLATFORMS 覆盖）
#   pnpm run build        = build-only（Vite 生产构建，顺带生成 auto-imports.d.ts 等声明）
#                          + type-check（vue-tsc），串行执行的原因见 package.json 注释；
#   cargo test            = src-tauri 全部单元测试（config / opener / importer /
#                          shortcut / tray / updater）。
set -euo pipefail

export PATH="$HOME/.cargo/bin:$PATH"

# 编译产物目录指向数据卷（.cnb.yml 已挂 /root/zoro-target:copy-on-write）：
# 单测是 debug profile，产物跨流水线复用后，二次运行只剩增量编译
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/root/zoro-target}"

# Node：更新清单发布关卡（零第三方依赖，三端都能跑）
node --test ci/build-manifest.test.mjs

# 前端：构建 + vue-tsc 类型检查
pnpm run build

# Rust：--locked 保证 Cargo.lock 与 Cargo.toml 一致（依赖变动必须显式提交 lockfile）
cargo test --locked --manifest-path src-tauri/Cargo.toml
