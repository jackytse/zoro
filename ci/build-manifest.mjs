#!/usr/bin/env node
/**
 * 更新清单（latest.json / latest-beta.json）组装与发布关卡。
 *
 * 被两条发布流水线共用，集中实现「平台识别 / URL 生成 / 发布前关卡」，
 * 避免 CNB 与 GitHub 两处逻辑漂移：
 *   - CNB:    ci/upload-release.sh
 *   - GitHub: .github/workflows/release.yml
 *
 * 子命令：
 *   assemble --sigs-dir <dir> --tag <tag> --url-mode cnb|github
 *            [--repo-slug <slug>] [--out <file>]
 *       从 .sig 文件组装候选清单（只生成，不发布）。
 *   gate --candidate <file> [--current <file>] [--tag <tag>]
 *       判定候选清单能否覆盖线上清单：
 *         退出码 0  = 允许发布
 *         退出码 10 = 策略拒绝（缺平台 / 版本降级 / 同版本已完整）
 *         退出码 2  = 脚本或参数错误
 *       判定结果以单行 JSON 打印到 stdout（含 publish 与可读 reason）。
 *   --self-test
 *       运行 ci/build-manifest.test.mjs（node:test）。
 *
 * 环境变量：
 *   EXPECTED_PLATFORMS  逗号分隔的期望平台集合，默认
 *                       linux-x86_64,darwin-aarch64,windows-x86_64。
 *                       仅供将来有意下架某平台时覆盖；日常无需设置。
 *                       缺失任一平台即拒绝发布，保留线上完整清单。
 *
 * 关卡规则（向下兼容：JSON schema、端点 URL、附件名一律不变）：
 *   1. 候选必须覆盖全部期望平台；否则拒绝并列出缺失平台（绝不发布残缺清单）。
 *   2. 线上无清单（首次发布）→ 完整候选允许发布。
 *   3. candidate.version > current.version → 允许（semver，含预发布版本）。
 *   4. 同版本且线上清单缺平台 → 允许（从残缺补齐为完整）。
 *   5. candidate.version < current.version → 拒绝（防止旧 tag 重跑导致降级）。
 *   6. 同版本且线上已完整 → 拒绝（幂等跳过，无需无谓覆盖）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** 默认期望平台集合，与历史两个清单生成处的 candidates 数组一致。 */
export const DEFAULT_PLATFORMS = Object.freeze([
  'linux-x86_64',
  'darwin-aarch64',
  'windows-x86_64',
]);

/**
 * 平台识别后缀：签名文件名去掉 ".sig" 后，以该后缀匹配更新包。
 * 三端统一先去 ".sig" 再匹配，避免 CNB（包名为重命名后资产名）与
 * GitHub（签名文件名是 tauri 原始名）两套规则产生差异。
 */
const PLATFORM_SUFFIXES = Object.freeze([
  ['linux-x86_64', '.AppImage'],
  ['darwin-aarch64', '.app.tar.gz'],
  ['windows-x86_64', '-setup.exe'],
]);

/** GitHub 侧清单 URL 指向 release 上的重命名资产名。 */
const GITHUB_ASSET_NAMES = Object.freeze({
  'linux-x86_64': (version) => `zoro-${version}-linux-amd64.AppImage`,
  'darwin-aarch64': (version) => `zoro-${version}-macos-aarch64.app.tar.gz`,
  'windows-x86_64': (version) => `zoro-${version}-windows-amd64-setup.exe`,
});

/**
 * 解析期望平台集合。
 *
 * @param {string|string[]|undefined} value EXPECTED_PLATFORMS 环境变量值。
 * @returns {string[]} 去重去空白后的平台列表；空值回落到默认三平台。
 */
export function parseExpectedPlatforms(value) {
  if (Array.isArray(value)) return [...new Set(value.filter((p) => typeof p === 'string' && p.trim()))];
  if (typeof value !== 'string' || value.trim() === '') return [...DEFAULT_PLATFORMS];
  const list = value.split(',').map((p) => p.trim()).filter(Boolean);
  return list.length > 0 ? [...new Set(list)] : [...DEFAULT_PLATFORMS];
}

/**
 * 解析 semver 版本号（允许前导 v 与 build metadata）。
 *
 * @param {string} input 版本号字符串。
 * @returns {{core: number[], pre: string[]}|null} 解析结果；非法版本返回 null。
 */
export function parseSemver(input) {
  if (typeof input !== 'string') return null;
  const text = input.trim().replace(/^v/, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text);
  if (!match) return null;
  const pre = match[4] ? match[4].split('.') : [];
  if (pre.some((identifier) => identifier === '')) return null;
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre };
}

/**
 * 按 semver 规则比较两个版本号。
 *
 * @param {string} a 左侧版本号。
 * @param {string} b 右侧版本号。
 * @returns {number} a > b 返回 1，a < b 返回 -1，相等返回 0。
 * @throws {Error} 任一版本号非法时抛出（由调用方保守处理）。
 */
export function compareSemver(a, b) {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) {
    throw new Error(`非法版本号：${!left ? a : b}`);
  }

  for (let i = 0; i < 3; i += 1) {
    if (left.core[i] !== right.core[i]) {
      return left.core[i] < right.core[i] ? -1 : 1;
    }
  }

  const shared = Math.min(left.pre.length, right.pre.length);
  for (let i = 0; i < shared; i += 1) {
    const x = left.pre[i];
    const y = right.pre[i];
    const xIsNumber = /^\d+$/.test(x);
    const yIsNumber = /^\d+$/.test(y);
    let ordered = 0;
    if (xIsNumber && yIsNumber) {
      ordered = Number(x) - Number(y);
    } else if (xIsNumber) {
      // 数字标识符优先级低于非数字标识符
      ordered = -1;
    } else if (yIsNumber) {
      ordered = 1;
    } else {
      ordered = x < y ? -1 : x > y ? 1 : 0;
    }
    if (ordered !== 0) return ordered < 0 ? -1 : 1;
  }

  // 前缀标识符都相同：无预发布 > 有预发布；标识符更少者优先级更高。
  if (left.pre.length === right.pre.length) return 0;
  return left.pre.length < right.pre.length ? 1 : -1;
}

/**
 * 列出 platforms 中缺失的期望平台。
 *
 * @param {Record<string, unknown>|null|undefined} platforms 清单 platforms 对象。
 * @param {string[]} expected 期望平台集合。
 * @returns {string[]} 缺失的平台名。
 */
export function missingPlatforms(platforms, expected = DEFAULT_PLATFORMS) {
  const present = platforms && typeof platforms === 'object' ? Object.keys(platforms) : [];
  return expected.filter((platform) => !present.includes(platform));
}

/**
 * 判断清单是否覆盖全部期望平台。
 *
 * @param {Record<string, unknown>|null|undefined} platforms 清单 platforms 对象。
 * @param {string[]} expected 期望平台集合。
 * @returns {boolean} 完整返回 true。
 */
export function isComplete(platforms, expected = DEFAULT_PLATFORMS) {
  return missingPlatforms(platforms, expected).length === 0;
}

/**
 * 发布关卡：判定候选清单能否覆盖线上清单。
 *
 * @param {object} options 参数对象。
 * @param {object} options.candidate 候选清单（含 version / platforms）。
 * @param {object|null} options.current 线上清单；null 表示首次发布。
 * @param {string[]} options.expectedPlatforms 期望平台集合。
 * @param {string} [options.tag] 触发 tag，仅用于日志文案。
 * @returns {{publish: boolean, reason: string, missing: string[]}} 判定结果。
 */
export function evaluatePublish({ candidate, current, expectedPlatforms, tag }) {
  const expected = parseExpectedPlatforms(expectedPlatforms);
  const prefix = tag ? `[${tag}] ` : '';
  const candidatePlatforms = candidate && typeof candidate === 'object' ? candidate.platforms : null;
  const missing = missingPlatforms(candidatePlatforms, expected);

  // 完整性优先：残缺清单一律不发布，无论版本高低。
  if (missing.length > 0) {
    return {
      publish: false,
      reason: `${prefix}候选清单缺平台 [${missing.join(', ')}]，拒绝覆盖线上清单（保留上一份完整清单）`,
      missing,
    };
  }

  if (!candidate || typeof candidate.version !== 'string') {
    return { publish: false, reason: `${prefix}候选清单无 version 字段，拒绝发布`, missing: [] };
  }
  // 合法性校验必须早于首次发布分支：否则 current=null 时非法版本会被直接放行。
  if (!parseSemver(candidate.version)) {
    return {
      publish: false,
      reason: `${prefix}候选版本号非法（${candidate.version}），保守拒绝发布`,
      missing: [],
    };
  }

  // 线上无清单：首次发布，完整候选直接放行。
  if (!current || typeof current !== 'object') {
    return { publish: true, reason: `${prefix}线上无清单（首次发布），候选清单完整，允许发布`, missing: [] };
  }

  if (typeof current.version !== 'string') {
    return { publish: false, reason: `${prefix}线上清单无 version 字段，保守拒绝覆盖`, missing: [] };
  }

  let ordered = 0;
  try {
    ordered = compareSemver(candidate.version, current.version);
  } catch (error) {
    return {
      publish: false,
      reason: `${prefix}版本比较失败（${error.message}），保守拒绝覆盖`,
      missing: [],
    };
  }

  if (ordered > 0) {
    return {
      publish: true,
      reason: `${prefix}候选版本 ${candidate.version} > 线上 ${current.version}，允许发布`,
      missing: [],
    };
  }
  if (ordered < 0) {
    return {
      publish: false,
      reason: `${prefix}候选版本 ${candidate.version} < 线上 ${current.version}，拒绝降级覆盖`,
      missing: [],
    };
  }

  // 同版本：仅当线上残缺时允许补齐（修复线上已有的残缺清单所必需）。
  const currentMissing = missingPlatforms(current.platforms, expected);
  if (currentMissing.length > 0) {
    return {
      publish: true,
      reason: `${prefix}同版本 ${candidate.version}，线上缺平台 [${currentMissing.join(', ')}]，允许从残缺补齐为完整`,
      missing: [],
    };
  }
  return {
    publish: false,
    reason: `${prefix}同版本 ${candidate.version} 且线上清单已完整，无需覆盖（幂等跳过）`,
    missing: [],
  };
}

/**
 * 从签名文件组装候选清单。
 *
 * @param {object} options 参数对象。
 * @param {string} options.sigDir 存放 .sig 文件的目录。
 * @param {string} options.tag 发布 tag（形如 v0.1.19 或 v0.1.20-beta.1）。
 * @param {string} options.urlMode 清单 URL 生成模式：cnb 或 github。
 * @param {string} [options.repoSlug] CNB 仓库 slug（urlMode=cnb 时必填）。
 * @returns {object} 候选清单对象（version / notes / pub_date / platforms）。
 */
export function assembleManifest({ sigDir, tag, urlMode, repoSlug }) {
  if (urlMode !== 'cnb' && urlMode !== 'github') {
    throw new Error(`未知 --url-mode: ${urlMode}（仅支持 cnb / github）`);
  }
  if (urlMode === 'cnb' && !repoSlug) {
    throw new Error('urlMode=cnb 时需要 --repo-slug');
  }

  const version = tag.replace(/^v/, '');
  const base = urlMode === 'cnb'
    ? `https://cnb.cool/${repoSlug}/-/releases/download/${tag}`
    : `https://github.com/jackytse/zoro/releases/download/${tag}`;
  const sigFiles = fs.readdirSync(sigDir).filter((name) => name.endsWith('.sig'));
  const packageNames = sigFiles.map((name) => name.slice(0, -'.sig'.length));

  const platforms = {};
  for (const [platform, suffix] of PLATFORM_SUFFIXES) {
    // 防前缀混淆：多个候选时取最长的包名（与历史内联实现一致）。
    const packageName = packageNames
      .filter((name) => name.endsWith(suffix))
      .sort((a, b) => b.length - a.length)[0];
    if (!packageName) continue;

    const signature = fs.readFileSync(path.join(sigDir, `${packageName}.sig`), 'utf8').trim();
    const assetName = urlMode === 'cnb'
      ? packageName
      : GITHUB_ASSET_NAMES[platform](version);
    platforms[platform] = { signature, url: `${base}/${assetName}` };
  }

  return {
    version,
    notes: `zoro ${tag}`,
    pub_date: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    platforms,
  };
}

/**
 * 解析形如 --sigs-dir <value> 的参数，短横线自动转驼峰。
 *
 * @param {string[]} argv 参数数组。
 * @returns {Record<string, string|boolean>} 解析结果。
 */
function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2).replace(/-([a-z])/g, (_, char) => char.toUpperCase());
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

/**
 * 读取 JSON 文件；文件缺失或为空时返回 null（用于「线上无清单」场景）。
 *
 * @param {string|boolean|undefined} file 文件路径。
 * @returns {object|null} 解析后的 JSON 对象。
 */
function readJsonMaybe(file) {
  if (!file || file === true || file === 'none') return null;
  if (!fs.existsSync(file) || fs.statSync(file).size === 0) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * CLI 入口。
 *
 * @param {string[]} argv 不含 node 与脚本路径的参数。
 * @returns {Promise<void>} 命令完成时 resolve。
 */
async function main(argv) {
  if (argv.includes('--self-test')) {
    const testFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'build-manifest.test.mjs');
    const result = spawnSync(process.execPath, ['--test', testFile], { stdio: 'inherit' });
    process.exitCode = result.status ?? 1;
    return;
  }

  const [command, ...rest] = argv;
  const args = parseArgs(rest);

  if (command === 'assemble') {
    if (!args.sigsDir || !args.tag || !args.urlMode) {
      throw new Error('assemble 需要 --sigs-dir / --tag / --url-mode');
    }
    const manifest = assembleManifest({
      sigDir: args.sigsDir,
      tag: args.tag,
      urlMode: args.urlMode,
      repoSlug: args.repoSlug,
    });
    const json = `${JSON.stringify(manifest, null, 2)}\n`;
    if (args.out && args.out !== true) {
      fs.writeFileSync(args.out, json, 'utf8');
    } else {
      process.stdout.write(json);
    }
    console.error('=== 组装的 platforms ===');
    console.error(JSON.stringify(manifest.platforms, null, 2));
    return;
  }

  if (command === 'gate') {
    if (!args.candidate) throw new Error('gate 需要 --candidate <file>');
    const candidate = JSON.parse(fs.readFileSync(args.candidate, 'utf8'));
    const current = readJsonMaybe(args.current);
    const result = evaluatePublish({
      candidate,
      current,
      expectedPlatforms: process.env.EXPECTED_PLATFORMS,
      tag: typeof args.tag === 'string' ? args.tag : undefined,
    });
    console.log(JSON.stringify(result));
    process.exitCode = result.publish ? 0 : 10;
    return;
  }

  throw new Error(`未知子命令: ${command ?? '(空)'}（可用 assemble / gate / --self-test）`);
}

const invokedName = process.argv[1] ? path.basename(process.argv[1]) : '';
if (invokedName === 'build-manifest.mjs') {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`build-manifest: ${error.message}`);
    process.exitCode = 2;
  }
}
