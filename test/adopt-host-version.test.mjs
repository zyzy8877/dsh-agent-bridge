import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pinHostVersions, adoptHostVersion } from '../scripts/adopt-host-version.mjs';

const manifest = `{
  "name": "fixture",
  "version": "0.2.2-rc.3-2",
  "peerDependencies": {
    "@deepseek-ai/cordis": "4.1.0",
    "@deepseek-ai/dsh-credentials": "0.2.2-rc.3",
    "@deepseek-ai/dsh": "0.2.2-rc.3",
    "@deepseek-ai/schemastery": "3.19.0"
  },
  "peerDependenciesMeta": {
    "@deepseek-ai/dsh": { "optional": true }
  },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } },
  "engines": {
    "node": ">=22.13",
    "dsh": ">=0.2.2-rc.3 <0.3.0-0"
  }
}
`;
const current = { '@deepseek-ai/cordis': '4.1.0', '@deepseek-ai/dsh-credentials': '0.2.2-rc.3', '@deepseek-ai/dsh': '0.2.2-rc.3', '@deepseek-ai/schemastery': '3.19.0' };
const upgraded = { ...current, '@deepseek-ai/dsh-credentials': '0.2.2-rc.4', '@deepseek-ai/dsh': '0.2.2-rc.4', '@deepseek-ai/cordis': '4.2.0' };

test('替换为宿主实际版本：旧版本移出清单，只改变化项，保留其余内容与格式', () => {
  const { text, changes } = pinHostVersions(manifest, upgraded);
  assert.deepEqual(JSON.parse(text).peerDependencies, upgraded);
  assert.deepEqual(changes.map(change => change.name), ['@deepseek-ai/cordis', '@deepseek-ai/dsh-credentials', '@deepseek-ai/dsh', '插件版本号', '宿主准入范围']);
  assert.deepEqual(JSON.parse(text).peerDependenciesMeta, JSON.parse(manifest).peerDependenciesMeta);
  assert.equal(text.split('\n').length, manifest.split('\n').length);
});

test('插件版本号跟随宿主：宿主换版本时改成宿主版本并丢掉旧后缀，宿主未换时保留人工追加的后缀', () => {
  const adopted = pinHostVersions(manifest, upgraded);
  assert.equal(JSON.parse(adopted.text).version, '0.2.2-rc.4');
  assert.deepEqual(adopted.changes.find(change => change.name === '插件版本号'), { name: '插件版本号', from: '0.2.2-rc.3-2', to: '0.2.2-rc.4' });
  const otherPackageOnly = pinHostVersions(manifest, { ...current, '@deepseek-ai/cordis': '4.2.0' });
  assert.equal(JSON.parse(otherPackageOnly.text).version, '0.2.2-rc.3-2');
  assert.deepEqual(otherPackageOnly.changes.map(change => change.name), ['@deepseek-ai/cordis']);
});

test('宿主准入范围跟随实测版本：下限是宿主版本，上限是下一个小版本的最早预发布版；宿主未换时不动', () => {
  const adopted = pinHostVersions(manifest, upgraded);
  assert.deepEqual(JSON.parse(adopted.text).engines, { node: '>=22.13', dsh: '>=0.2.2-rc.4 <0.3.0-0' });
  assert.deepEqual(adopted.changes.at(-1), { name: '宿主准入范围', from: '>=0.2.2-rc.3 <0.3.0-0', to: '>=0.2.2-rc.4 <0.3.0-0' });
  // 同名的 dsh 配置段不是版本范围，不能被改写。
  assert.deepEqual(JSON.parse(adopted.text).dsh, JSON.parse(manifest).dsh);
  const nextMinorHost = { ...current, '@deepseek-ai/dsh-credentials': '0.3.0', '@deepseek-ai/dsh': '0.3.0' };
  assert.equal(JSON.parse(pinHostVersions(manifest, nextMinorHost).text).engines.dsh, '>=0.3.0 <0.4.0-0');
  const otherPackageOnly = pinHostVersions(manifest, { ...current, '@deepseek-ai/cordis': '4.2.0' });
  assert.equal(JSON.parse(otherPackageOnly.text).engines.dsh, '>=0.2.2-rc.3 <0.3.0-0');
  assert.throws(() => pinHostVersions(manifest.replace(',\n    "dsh": ">=0.2.2-rc.3 <0.3.0-0"', ''), upgraded), /engines\.dsh/);
});

test('已与宿主一致时不改动；宿主缺包或版本格式异常时拒绝', () => {
  assert.deepEqual(pinHostVersions(manifest, current), { text: manifest, changes: [] });
  assert.throws(() => pinHostVersions(manifest, { ...current, '@deepseek-ai/schemastery': undefined }), /找不到.*schemastery/);
  assert.throws(() => pinHostVersions(manifest, { ...current, '@deepseek-ai/dsh': '0.2.2 || *' }), /格式/);
});

test('任一步验证失败时还原清单原文，全部通过时保留替换', async t => {
  const root = await mkdtemp(join(tmpdir(), 'adopt-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'package.json');
  await writeFile(path, manifest);
  const seen = [];
  await assert.rejects(adoptHostVersion({ manifestPath: path, installedVersions: upgraded, steps: ['build', 'native', 'upgrade'],
    runStep: async step => { seen.push(step); if (step === 'native') throw new Error('步骤失败：native'); } }), error => error.restored === true);
  assert.deepEqual(seen, ['build', 'native']);
  assert.equal(await readFile(path, 'utf8'), manifest);
  const kept = await adoptHostVersion({ manifestPath: path, installedVersions: upgraded, steps: ['build'], runStep: async () => {} });
  assert.equal(kept.changes.length, 5);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).peerDependencies, upgraded);
});
