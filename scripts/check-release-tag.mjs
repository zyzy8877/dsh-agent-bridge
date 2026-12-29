import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import manifest from '../package.json' with { type: 'json' };

export function releaseVersion(version) {
  if (typeof version !== 'string') throw new Error('版本标签缺少版本号');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-(beta|rc)\.(\d+))?$/.exec(version);
  const parts = match && [match[1], match[2], match[3], match[5] ?? '0'];
  if (!parts || parts.some(part => !Number.isSafeInteger(+part) || String(+part) !== part)) {
    throw new Error('版本标签只允许 vX.Y.Z、vX.Y.Z-beta.N 或 vX.Y.Z-rc.N');
  }
  const [major, minor, patch, sequence] = parts.map(Number);
  const stage = match[4];
  return { channel: stage ? 'next' : 'latest', order: [major, minor, patch, stage === 'beta' ? 0 : stage === 'rc' ? 1 : 2, sequence] };
}

export function checkReleaseTag({ tag, version, commit, main }) {
  if (tag !== 'v' + version) throw new Error('版本标签与 package.json 不匹配');
  if (!commit || commit !== main) throw new Error('标签与 main 当前提交不一致');
  return releaseVersion(version).channel;
}

export function checkGitTag() {
  if (process.env.GITHUB_REF_TYPE !== 'tag') throw new Error('只有推送版本标签才能进入发布检查');
  const commitOf = ref => execFileSync('git', ['rev-parse', '--verify', ref + '^{commit}'], { encoding: 'utf8' }).trim();
  const tag = process.env.GITHUB_REF_NAME;
  const commit = commitOf('HEAD');
  const channel = checkReleaseTag({ tag, version: manifest.version, commit, main: commitOf('refs/remotes/origin/main') });
  if (commitOf('refs/tags/' + tag) !== commit || process.env.GITHUB_SHA !== commit) throw new Error('版本标签已变更');
  return channel;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) checkGitTag();
