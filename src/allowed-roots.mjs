import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';

const inside = (root, path) => { const suffix = relative(root, path); return suffix === '' || (!suffix.startsWith('..' + sep) && suffix !== '..' && !isAbsolute(suffix)); };

// 目录是否在允许的根目录之内。根目录取真实路径再比较，传入的目录也须是已解析的真实路径：
// 两边都不带符号链接，指向白名单之外的链接才绕不过去。提交计划与首次绑定共用这一个判断。
export async function withinAllowedRoots(allowedRoots, resolvedDirectory) {
  const roots = await Promise.all(allowedRoots.map(root => realpath(root).catch(fault => {
    // 已删除或未挂载的根目录不授权任何目录，也不该连累其余根目录；其他错误（例如无权读取）照常报出。
    if (fault.code === 'ENOENT' || fault.code === 'ENOTDIR') return null;
    throw fault;
  })));
  return roots.some(root => root !== null && inside(root, resolvedDirectory));
}
