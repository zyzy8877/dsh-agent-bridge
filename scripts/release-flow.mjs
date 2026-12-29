import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { releaseVersion } from './check-release-tag.mjs';
import { assets, repository } from './release-package.mjs';

export function assertReleaseContext(env, event) {
  if (env.RELEASE_ENABLED !== 'true' || env.GITHUB_ACTIONS !== 'true' || env.GITHUB_REPOSITORY !== repository ||
      env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_REF_TYPE !== 'tag' || event.ref !== 'refs/tags/' + env.GITHUB_REF_NAME ||
      event.created !== true || event.deleted !== false || event.forced !== false) {
    throw new Error('发布未开启或不属于本仓库的首次推送版本标签事件');
  }
}

function ahead(version, baseline) {
  const next = releaseVersion(version).order;
  const previous = releaseVersion(baseline).order;
  const index = next.findIndex((part, i) => part !== previous[i]);
  return index !== -1 && next[index] > previous[index];
}

// 同版本只允许恢复同一份归档。发布超时后再次读取，禁止覆盖版本或倒退标签。
export function registryState(candidate, metadata) {
  if (!metadata) return 'missing';
  assert.equal(metadata.name, candidate.package);
  const { channel, version, integrity } = candidate;
  const tags = metadata['dist-tags'];
  const existing = metadata.versions[version];
  if (existing) {
    assert.equal(existing.dist.integrity, integrity, 'npm 同版本内容冲突');
    assert.equal(tags[channel], version, 'npm 版本存在但渠道未指向它，需人工核对');
    return 'verified';
  }
  if (tags[channel]) assert(ahead(version, tags[channel]), '禁止回退 npm 渠道');
  if (channel === 'next' && tags.latest) assert(ahead(version, tags.latest), '预发布版本必须高于当前稳定版');
  return 'missing';
}

async function checkRegistry(candidate, npm) {
  const metadata = await npm.read(candidate.package);
  if (registryState(candidate, metadata) === 'missing') return false;
  const bytes = await npm.download(metadata.versions[candidate.version].dist.tarball);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), candidate.sha256, 'npm 下载包与候选包不一致');
  return true;
}

async function checkAssets(release, candidate, github, stage) {
  assert.equal(release.tag_name, 'v' + candidate.version);
  assert.equal(release.target_commitish, candidate.commit, 'Release 目标提交不一致');
  assert.equal(release.prerelease, candidate.channel === 'next');
  assert.equal(release.body, github.description, '拒绝改写其他来源的 Release');
  for (const asset of release.assets) assert(assets.includes(asset.name), 'Release 存在未知附件');
  for (const name of assets) {
    const bytes = await readFile('dist/' + name);
    let asset = release.assets.find(file => file.name === name);
    if (!asset && stage === 'draft' && release.draft) asset = await github.upload(release.id, name, bytes);
    assert(asset && asset.state === 'uploaded', '缺少完整的 Release 附件 ' + name);
    assert.equal(asset.digest, 'sha256:' + createHash('sha256').update(bytes).digest('hex'), 'Release 附件冲突 ' + name);
  }
}

// 分开处理 GitHub 写入和 npm 发布权限。重跑只能补齐草稿或已验证的同一版本。
export async function runReleaseStep(stage, candidate, { github, npm }) {
  if (stage === 'npm') {
    if (await checkRegistry(candidate, npm)) return;
    await npm.publish(candidate);
    for (const wait of [0, 2000, 5000, 10000, 20000]) {
      await delay(wait);
      if (await checkRegistry(candidate, npm)) return;
    }
    throw new Error('npm 尚未返回已发布版本，保留草稿并等待复核');
  }
  assert(['draft', 'finish'].includes(stage));
  const published = await checkRegistry(candidate, npm);
  const existing = await github.find();
  if (stage === 'finish' || existing?.draft === false) assert(published, 'npm 归档尚未验证');
  if (stage === 'finish') assert(existing, '找不到已核验的草稿');
  const release = existing ?? await github.create();
  await checkAssets(release, candidate, github, stage);
  if (stage === 'finish' && release.draft) {
    const confirmed = await github.publish(release.id);
    assert.equal(confirmed.draft, false);
    await checkAssets(confirmed, candidate, github, stage);
  }
}
