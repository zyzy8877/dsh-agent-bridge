export const bridgeId = 'dsh-agent-bridge';
// Git 与注册表是同一插件的两种来源。只接受本项目明确使用的包名。
export const gitPackage = 'dsh-codex-bridge';
export const npmPackage = '@zyzy8877/dsh-agent-bridge';
export const bridgePackages = [gitPackage, npmPackage];
export const previousBridgeId = 'codex-bridge';

export function isBridgeId(id) {
  return id === bridgeId || id === previousBridgeId;
}

// DSH 按层替换整个 config，disabled 独立覆盖。两个 ID 并存时不能猜测哪份目录授权有效。
export function bridgePatch(layers) {
  let selected;
  for (const entries of layers) {
    const matches = [findPatchEntry(entries, bridgeId), findPatchEntry(entries, previousBridgeId)].filter(Boolean);
    if (matches.length > 1) throw new Error('同一补丁中有重复的桥接条目，请合并为一条 dsh-agent-bridge');
    const entry = matches[0];
    if (!entry) continue;
    if (entry.name && !bridgePackages.includes(entry.name)) throw new Error('插件配置身份不一致');
    if (selected && selected.id !== entry.id) throw new Error('新旧桥接 ID 同时存在，请统一为 dsh-agent-bridge');
    selected = { ...selected, ...entry };
  }
  return selected;
}

// 条目可能嵌在 insert 列表或分组的 config 列表里。带 insert 的条目是“往某个分组里插入”，它的 id 指向分组而不是定义。
export function findPatchEntry(entries, id) {
  const matches = [];
  function collect(rows) {
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      if (row.id === id && !row.insert) matches.push(row);
      if (Array.isArray(row.insert)) collect(row.insert);
      if (Array.isArray(row.config)) collect(row.config);
    }
  }
  collect(entries);
  if (matches.length > 1) throw new Error('同一补丁中有重复的 ' + id + ' 条目，请先合并配置');
  return matches[0];
}
