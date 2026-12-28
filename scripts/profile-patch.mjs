import { bridgeId, isBridgeId } from '../src/bridge-config.mjs';
import { hostYaml } from './host-location.mjs';

const begin = '# BEGIN CODEX HARNESS BRIDGE';
const end = '# END CODEX HARNESS BRIDGE';

export function bridgePatchConfig(contents) {
  const start = contents.indexOf(begin);
  if (start < 0) {
    if (contents.includes(end)) throw new Error('Incomplete bridge configuration marker');
    return undefined;
  }
  const finish = contents.indexOf(end, start);
  if (finish < 0) throw new Error('Incomplete bridge configuration marker');
  if (contents.indexOf(begin, start + begin.length) >= 0) throw new Error('桥接配置块不唯一，保持原文件');
  const bodyStart = start + begin.length;
  const document = hostYaml().parseDocument(contents.slice(bodyStart, finish));
  if (document.errors.length) throw new Error('桥接配置 YAML 无法解析，保持原文件');
  const entries = document.toJS();
  if (!Array.isArray(entries)) throw new Error('桥接配置必须是插件列表');
  const indexes = entries.flatMap((entry, index) => isBridgeId(entry?.id) ? [index] : []);
  if (indexes.length !== 1 || entries[indexes[0]].name !== 'dsh-codex-bridge') throw new Error('桥接配置身份不唯一，保持原文件');
  return entries[indexes[0]].config ?? {};
}

// 卸载用：只删桥接自己的条目。用户可能把别的插件也写在这一块里，整块删除会连带删掉它们。
export function withoutBridgeEntry(contents) {
  if (bridgePatchConfig(contents) === undefined) return contents;
  const start = contents.indexOf(begin);
  const finish = contents.indexOf(end, start);
  const document = hostYaml().parseDocument(contents.slice(start + begin.length, finish));
  const kept = document.contents.items.filter(entry => !isBridgeId(entry.get('id')));
  if (kept.length) {
    document.contents.items = kept;
    return contents.slice(0, start) + begin + '\n' + document.toString() + contents.slice(finish);
  }
  const afterMarker = finish + end.length;
  return contents.slice(0, start) + contents.slice(contents[afterMarker] === '\n' ? afterMarker + 1 : afterMarker);
}

export function renderBridgePatch(contents, allowedRoots) {
  const config = bridgePatchConfig(contents);
  if (!config) {
    return contents.trimEnd() + '\n\n' + [begin, '- id: ' + bridgeId, '  name: dsh-codex-bridge', '  config:',
      '    port: 21986', '    allowedRoots: ' + JSON.stringify(allowedRoots), end, ''].join('\n');
  }
  // 升级没有配置修改权限；即使传入不同目录，也不能把安装参数当成变更授权。
  if (JSON.stringify(config.allowedRoots) === JSON.stringify(allowedRoots)) return contents;
  throw new Error('UPGRADE_CONFIG_CHANGE_DENIED: 升级不得修改 allowedRoots；请使用原目录，配置变更须单独明确授权');
}
