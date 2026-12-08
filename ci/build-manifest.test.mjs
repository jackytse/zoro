/**
 * 更新清单发布关卡的自动化测试（node:test + node:assert，零第三方依赖）。
 *
 * 覆盖：残缺拒绝 / 首次发布 / 同版本补齐 / 低版本拒绝 / 预发布 semver /
 *       EXPECTED_PLATFORMS 覆盖 / 幂等跳过 / 非法版本保守拒绝。
 * 运行：node --test ci/build-manifest.test.mjs 或 node ci/build-manifest.mjs --self-test
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_PLATFORMS,
  parseExpectedPlatforms,
  parseSemver,
  compareSemver,
  missingPlatforms,
  isComplete,
  evaluatePublish,
} from './build-manifest.mjs';

/** 构造一份测试清单：platforms 的每个条目都带占位签名与 URL。 */
function makeManifest(version, platformKeys) {
  const platforms = {};
  for (const key of platformKeys) {
    platforms[key] = {
      signature: `sig-${key}`,
      url: `https://example.test/${version}/${key}`,
    };
  }
  return {
    version,
    notes: `zoro ${version}`,
    pub_date: '2026-01-01T00:00:00Z',
    platforms,
  };
}

const ALL = [...DEFAULT_PLATFORMS];
const WITHOUT_MAC = ['linux-x86_64', 'windows-x86_64'];

test('①候选缺一个平台 → 拒绝发布，并列出缺失平台（保留旧清单）', () => {
  const candidate = makeManifest('0.1.19', WITHOUT_MAC);
  const current = makeManifest('0.1.18', ALL);
  const result = evaluatePublish({ candidate, current, expectedPlatforms: ALL, tag: 'v0.1.19' });
  assert.equal(result.publish, false);
  assert.deepEqual(result.missing, ['darwin-aarch64']);
  assert.match(result.reason, /darwin-aarch64/);
  assert.match(result.reason, /v0\.1\.19/);
});

test('②候选三平台齐全、线上无清单 → 首次发布允许', () => {
  const result = evaluatePublish({
    candidate: makeManifest('0.1.19', ALL),
    current: null,
    expectedPlatforms: ALL,
  });
  assert.equal(result.publish, true);
  assert.deepEqual(result.missing, []);
});

test('③同版本残缺 → 完整：允许补齐（修复线上残缺 0.1.19）', () => {
  const candidate = makeManifest('0.1.19', ALL);
  const current = makeManifest('0.1.19', WITHOUT_MAC);
  const result = evaluatePublish({ candidate, current, expectedPlatforms: ALL });
  assert.equal(result.publish, true);
  assert.match(result.reason, /补齐/);
});

test('④低版本候选 → 拒绝（不降级）', () => {
  const candidate = makeManifest('0.1.18', ALL);
  const current = makeManifest('0.1.19', ALL);
  const result = evaluatePublish({ candidate, current, expectedPlatforms: ALL });
  assert.equal(result.publish, false);
  assert.match(result.reason, /降级/);
});

test('⑤预发布版 semver 比较正确', () => {
  assert.ok(compareSemver('0.1.20-beta.2', '0.1.20-beta.1') > 0);
  assert.ok(compareSemver('0.1.20-beta.1', '0.1.20') < 0);
  assert.ok(compareSemver('0.1.20', '0.1.20-beta.2') > 0);
  assert.ok(compareSemver('0.1.20', '0.1.19') > 0);
  // 数字标识符按数值比较：beta.11 > beta.2（而非字典序）
  assert.ok(compareSemver('0.1.20-beta.11', '0.1.20-beta.2') > 0);
  // 字母标识符按字典序，且数字标识符优先级低于字母
  assert.ok(compareSemver('0.1.20-beta.1', '0.1.20-rc.1') < 0);
  assert.ok(compareSemver('0.1.20-1', '0.1.20-alpha') < 0);
  // 前导 v 与 build metadata 不改变优先级
  assert.equal(compareSemver('v0.1.19', '0.1.19'), 0);
  assert.equal(compareSemver('0.1.19+build.5', '0.1.19'), 0);
});

test('⑤-b 预发布候选高于正式线上 → 允许；预发布候选低于正式线上 → 拒绝', () => {
  const higher = evaluatePublish({
    candidate: makeManifest('0.1.20-beta.1', ALL),
    current: makeManifest('0.1.19', ALL),
    expectedPlatforms: ALL,
  });
  assert.equal(higher.publish, true);

  const lower = evaluatePublish({
    candidate: makeManifest('0.1.19-beta.1', ALL),
    current: makeManifest('0.1.19', ALL),
    expectedPlatforms: ALL,
  });
  assert.equal(lower.publish, false);
});

test('⑥期望平台集合被 EXPECTED_PLATFORMS 覆盖', () => {
  const expected = parseExpectedPlatforms('linux-x86_64,windows-x86_64');
  assert.deepEqual(expected, ['linux-x86_64', 'windows-x86_64']);

  const candidate = makeManifest('0.1.19', WITHOUT_MAC);
  const current = makeManifest('0.1.18', ALL);
  // 按缩减后的集合：候选已完整，允许发布
  assert.equal(evaluatePublish({ candidate, current, expectedPlatforms: expected }).publish, true);
  // 按默认三平台：仍缺 darwin-aarch64，拒绝发布
  assert.equal(evaluatePublish({ candidate, current, expectedPlatforms: DEFAULT_PLATFORMS }).publish, false);
});

test('parseExpectedPlatforms 默认值、空值与空白处理', () => {
  assert.deepEqual(parseExpectedPlatforms(undefined), ALL);
  assert.deepEqual(parseExpectedPlatforms(''), ALL);
  assert.deepEqual(parseExpectedPlatforms('   '), ALL);
  assert.deepEqual(parseExpectedPlatforms(' darwin-aarch64 , linux-x86_64 '), [
    'darwin-aarch64',
    'linux-x86_64',
  ]);
  assert.deepEqual(parseExpectedPlatforms('linux-x86_64,linux-x86_64'), ['linux-x86_64']);
});

test('同版本且线上已完整 → 拒绝（幂等跳过，不无谓覆盖）', () => {
  const result = evaluatePublish({
    candidate: makeManifest('0.1.19', ALL),
    current: makeManifest('0.1.19', ALL),
    expectedPlatforms: ALL,
  });
  assert.equal(result.publish, false);
  assert.match(result.reason, /幂等/);
});

test('非法版本 → 保守拒绝（候选或线上任一非法）', () => {
  const badCandidate = evaluatePublish({
    candidate: makeManifest('not-semver', ALL),
    current: makeManifest('0.1.19', ALL),
    expectedPlatforms: ALL,
  });
  assert.equal(badCandidate.publish, false);

  const badCurrent = evaluatePublish({
    candidate: makeManifest('0.1.20', ALL),
    current: makeManifest('garbage', ALL),
    expectedPlatforms: ALL,
  });
  assert.equal(badCurrent.publish, false);

  assert.equal(parseSemver('0.1'), null);
  assert.equal(parseSemver('0.1.19-'), null);
});

test('S7：非法版本号 + 线上无清单（首次发布）→ 保守拒绝', () => {
  const result = evaluatePublish({
    candidate: makeManifest('not-a-version', ALL),
    current: null,
    expectedPlatforms: ALL,
  });
  assert.equal(result.publish, false);
  assert.match(result.reason, /版本号非法/);
  assert.match(result.reason, /not-a-version/);
});

test('missingPlatforms / isComplete 基础行为', () => {
  assert.deepEqual(missingPlatforms(makeManifest('0.1.19', WITHOUT_MAC).platforms, ALL), [
    'darwin-aarch64',
  ]);
  assert.equal(isComplete(makeManifest('0.1.19', ALL).platforms, ALL), true);
  assert.equal(isComplete(null, ALL), false);
  assert.equal(isComplete({}, []), true);
});
