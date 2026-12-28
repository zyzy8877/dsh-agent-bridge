import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import manifest from '../package.json' with { type: 'json' };

export function checkReleaseTag({ tag, version, commit, main }) {
  if (!/^v\d+\.\d+\.\d+(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/.test(tag) || tag !== 'v' + version) {
    throw new Error('版本标签与 package.json 不匹配');
  }
  if (!commit || commit !== main) throw new Error('标签与 main 当前提交不一致');
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.env.GITHUB_REF_TYPE !== 'tag') throw new Error('只有推送版本标签才能进入发布检查');
  const commitOf = ref => execFileSync('git', ['rev-parse', '--verify', ref + '^{commit}'], { encoding: 'utf8' }).trim();
  checkReleaseTag({ tag: process.env.GITHUB_REF_NAME, version: manifest.version,
    commit: commitOf('HEAD'), main: commitOf('refs/remotes/origin/main') });
}
