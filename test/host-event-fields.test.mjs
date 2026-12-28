import test from 'node:test';
import assert from 'node:assert/strict';
import { cancelScopeEventFields, consumedEventFields, consumedHeaderFields, consumedSessionEventTypes, eventSchemaIssues,
  expectedEventLiterals, foldedEventFields, optionalEventFields } from '../src/host-event-fields.mjs';

// 按登记的事件、字段与取值合成一份齐全的结构定义，格式与宿主发布的 persistence-schema.json 相同；
// 各测试再改掉其中一处，验证核对函数点名的是哪一项。
function completeSchema() {
  const nodes = {};
  const put = node => { const key = String(Object.keys(nodes).length + 1).padStart(16, '0'); nodes[key] = node; return key; };
  const text = put({ kind: 'primitive', type: 'string' });
  const object = fields => put({ kind: 'object', indices: [], properties: Object.entries(fields).map(([name, type]) => ({ name, type, optional: false })) });
  // 把一组点分路径变成嵌套对象；登记了取值的路径是字面量的联合，消息内容是对象数组。
  const shape = (paths, literals, prefix = '') => {
    const children = new Map();
    for (const path of paths) {
      const [head, ...rest] = path.split('.');
      children.set(head, [...(children.get(head) ?? []), ...(rest.length ? [rest.join('.')] : [])]);
    }
    return object(Object.fromEntries([...children].map(([head, rest]) => {
      const here = prefix + head;
      if (literals[here]) return [head, put({ kind: 'union', types: literals[here].map(value => put({ kind: 'literal', value })) })];
      if (!rest.length) return [head, text];
      const nested = shape(rest, literals, here + '.');
      return [head, here === 'message.content' ? put({ kind: 'array', element: nested }) : nested];
    })));
  };
  const root = key => key + '0'.repeat(48);
  const roots = [{ key: 'SessionHeader', kind: 'header', digest: root(object(Object.fromEntries(consumedHeaderFields.map(field => [field, text])))) }];
  for (const type of consumedSessionEventTypes) {
    const paths = consumedEventFields.filter(([eventType]) => eventType === type).map(([, path]) => path);
    const data = shape(paths, expectedEventLiterals[type] ?? {});
    roots.push({ key: 'event:' + type, kind: 'event', event: type, surface: false, digest: root(object({ data, seq: text, time: text, type: text })) });
  }
  return { formatVersion: 2, roots, nodes };
}

// 取事件 data 下某条路径所在的对象节点和属性，供测试改动。
function propertyAt(schema, type, path) {
  const root = schema.roots.find(candidate => candidate.event === type);
  let node = schema.nodes[root.digest.slice(0, 16)];
  let property;
  for (const segment of ['data', ...path.split('.')]) {
    if (property) {
      node = schema.nodes[property.type];
      if (node.kind === 'array') node = schema.nodes[node.element];
    }
    property = node.properties.find(candidate => candidate.name === segment);
  }
  return { owner: node, property };
}

test('登记的事件、字段与取值在齐全的结构定义里都能找到', () => {
  assert.deepEqual(eventSchemaIssues(completeSchema()), []);
  assert.deepEqual(consumedSessionEventTypes.toSorted(), [...new Set([...Object.keys(foldedEventFields), ...Object.keys(cancelScopeEventFields)])].toSorted());
  assert.ok(consumedEventFields.some(([type, path]) => type === 'user/message' && path === 'source.rpcId'), '读到才用的字段也在核对范围内');
});

test('必需字段被改名、变成可选或只在部分形态里存在时分别点名', () => {
  const renamed = completeSchema();
  propertyAt(renamed, 'turn/end', 'reason.kind').property.name = 'type';
  assert.deepEqual(eventSchemaIssues(renamed), ['turn/end 的 reason.kind 不存在']);

  const loosened = completeSchema();
  propertyAt(loosened, 'job/registered', 'jobId').property.optional = true;
  assert.deepEqual(eventSchemaIssues(loosened), ['job/registered 的 jobId 变成了可选']);

  // 宿主的 subagent/catalog 有多个版本的形态；新增一个不带 childId 的形态。
  const partial = completeSchema();
  const catalog = partial.nodes[partial.roots.find(root => root.event === 'subagent/catalog').digest.slice(0, 16)];
  const data = catalog.properties.find(candidate => candidate.name === 'data');
  partial.nodes['f'.repeat(16)] = { kind: 'object', indices: [], properties: [] };
  partial.nodes['e'.repeat(16)] = { kind: 'union', types: [data.type, 'f'.repeat(16)] };
  data.type = 'e'.repeat(16);
  assert.deepEqual(eventSchemaIssues(partial), ['subagent/catalog 的 childId 只在部分形态里存在']);
});

test('读到才用的字段只要某种形态里有就算在，全都没有时点名', () => {
  const schema = completeSchema();
  const sourceProperty = propertyAt(schema, 'user/message', 'source').property;
  // 消息来源是多种形态的联合，只有桥接派发的那种带请求标识。
  schema.nodes['d'.repeat(16)] = { kind: 'object', indices: [], properties: [] };
  schema.nodes['c'.repeat(16)] = { kind: 'union', types: ['d'.repeat(16), sourceProperty.type] };
  sourceProperty.type = 'c'.repeat(16);
  assert.deepEqual(eventSchemaIssues(schema), []);
  const renamed = completeSchema();
  propertyAt(renamed, 'user/message', 'source.rpcId').property.name = 'requestId';
  propertyAt(renamed, 'assistant/message', 'usage.cacheReadTokens').property.name = 'cachedTokens';
  assert.deepEqual(eventSchemaIssues(renamed), ['user/message 的 source.rpcId 不存在', 'assistant/message 的 usage.cacheReadTokens 不存在']);
  assert.ok(optionalEventFields['user/message'].includes('source.rpcId'));
});

test('据以分支的取值被宿主去掉时点名；事件或会话头字段整个不见时只报一次', () => {
  const schema = completeSchema();
  const kinds = schema.nodes[propertyAt(schema, 'turn/end', 'reason.kind').property.type];
  const completed = kinds.types.find(key => schema.nodes[key].value === 'completed');
  schema.nodes[completed].value = 'complete';
  assert.deepEqual(eventSchemaIssues(schema), ['turn/end 的 reason.kind 不再有取值 completed']);

  const withoutEvent = completeSchema();
  withoutEvent.roots = withoutEvent.roots.filter(root => root.event !== 'job/registered');
  propertyAt(withoutEvent, 'turn/end', 'reason').property.name = 'outcome';
  const header = withoutEvent.roots.find(root => root.kind === 'header');
  withoutEvent.nodes[header.digest.slice(0, 16)].properties = [];
  assert.deepEqual(eventSchemaIssues(withoutEvent), ['会话头的 cwd 不存在', 'turn/end 的 reason.kind 不存在',
    'turn/end 的 reason.error.code 不存在', 'turn/end 的 reason.error.message 不存在', '事件 job/registered 不在结构定义里']);
});
