import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { checkGitTag } from './check-release-tag.mjs';
import { registry, repository, verifyCandidate } from './release-package.mjs';
import { assertReleaseContext, runReleaseStep } from './release-flow.mjs';

const env = process.env;
const stage = process.argv[2];
assertReleaseContext(env, JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8')));
const channel = checkGitTag();
const candidate = await verifyCandidate();
assert.equal(candidate.channel, channel);
assert.equal(candidate.sha256, env.VERIFIED_SHA256, '发布归档与验收作业的摘要不一致');
const tag = 'v' + candidate.version;
const preview = channel === 'next';

async function request(url, options) {
  return fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(30000) });
}

const npm = {
  async read(name) {
    const response = await request(registry + name.replace('/', '%2f'));
    if (response.status === 404) return null;
    assert(response.ok, 'npm 查询失败 ' + response.status);
    return response.json();
  },
  async download(url) {
    assert.equal(new URL(url).origin, new URL(registry).origin);
    const response = await request(url);
    assert(response.ok, 'npm 回读失败 ' + response.status);
    return Buffer.from(await response.arrayBuffer());
  },
  async publish(pkg) {
    const mode = env.NPM_AUTH_MODE || 'oidc';
    const npmEnv = { ...env };
    const npmVersion = execFileSync('npm', ['--version'], { encoding: 'utf8' }).trim();
    const [major, minor, patch] = npmVersion.split('.').map(Number);
    assert(major > 11 || (major === 11 && (minor > 5 || (minor === 5 && patch >= 1))), '需要 npm >=11.5.1');
    if (mode === 'bootstrap') {
      assert(env.NODE_AUTH_TOKEN, '首次授权缺少 npm 环境的 NPM_TOKEN');
      assert.equal(await npm.read(pkg.package), null, '已有包只允许 OIDC 发布');
      // 配置只含变量引用，令牌不出现在命令行、磁盘或构建产物中。
      npmEnv.NPM_CONFIG_USERCONFIG = join(env.RUNNER_TEMP, 'bridge-publish.npmrc');
      await writeFile(npmEnv.NPM_CONFIG_USERCONFIG, '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\n', { mode: 0o600, flag: 'wx' });
    } else {
      assert.equal(mode, 'oidc');
      assert(!env.NODE_AUTH_TOKEN && env.ACTIONS_ID_TOKEN_REQUEST_URL, 'OIDC 模式不接受长期密钥');
    }
    // 从归档本身读取公开清单，避免根目录私有 Git 包参与发布。
    execFileSync('npm', ['publish', resolve('dist', pkg.filename), '--access=public', '--tag=' + pkg.channel,
      '--registry=' + registry, '--provenance', '--ignore-scripts'], { cwd: env.RUNNER_TEMP, env: npmEnv, stdio: 'inherit', timeout: 180000 });
  },
};

async function api(path, method = 'GET', body) {
  assert(env.GH_TOKEN, '缺少 GitHub Actions 自带令牌');
  const upload = Buffer.isBuffer(body);
  const base = upload ? 'https://uploads.github.com/' : 'https://api.github.com/';
  const response = await request(base + 'repos/' + repository + '/' + path, {
    method, headers: { Authorization: 'Bearer ' + env.GH_TOKEN, Accept: 'application/vnd.github+json',
      'Content-Type': upload ? 'application/octet-stream' : 'application/json' },
    body: upload ? body : JSON.stringify(body),
  });
  assert(response.ok, 'GitHub API 失败 ' + method + ' ' + path + ' ' + response.status);
  return response.json();
}

const description = ['npm  ' + candidate.package + '@' + candidate.version, 'SHA-256  ' + candidate.sha256,
  'Commit  ' + candidate.commit].join('\n\n');
const github = {
  description,
  async find() {
    // 按标签查询只返回公开版。列表可以找到上次运行中断后保留的草稿。
    for (let page = 1; ; page++) {
      const releases = await api('releases?per_page=100&page=' + page);
      const found = releases.find(item => item.tag_name === tag);
      if (found || releases.length < 100) return found;
    }
  },
  create: () => api('releases', 'POST', { tag_name: tag, target_commitish: candidate.commit, draft: true,
    prerelease: preview, name: 'DSH Agent Bridge ' + tag, body: description }),
  upload: (id, name, bytes) => api('releases/' + id + '/assets?name=' + encodeURIComponent(name), 'POST', bytes),
  publish: id => api('releases/' + id, 'PATCH', { draft: false, make_latest: preview ? 'false' : 'true' }),
};

await runReleaseStep(stage, candidate, { npm, github });
console.log(stage + ' 已验证 ' + tag + ' ' + candidate.sha256);
