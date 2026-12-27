import ts from 'typescript';

// 只读取模板的静态 SQL。插槽里的 TypeScript 由 AST 独立遍历，不能把字符串参数当成表名。
const slot = '\ufffc';
function tokens(template, fail) {
  const text = ts.isTemplateExpression(template)
    ? template.head.text + template.templateSpans.map((span) => slot + span.literal.text).join('')
    : template.text;
  const words = [];
  for (const [word] of text.matchAll(
    /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|\$([a-z_]\w*|)\$[\s\S]*?\$\1\$|"(?:[^"]|"")*"|[a-z_\ufffc][\w$\ufffc]*|\S/gi
  )) {
    if (word.startsWith('--') || word.startsWith('/*')) continue;
    if (word.startsWith("'") || word.startsWith('$')) words.push('?');
    else {
      if (word !== slot && word.includes(slot)) fail('业务 SQL 禁止拼接标识符或关键字');
      words.push(word.toLowerCase());
    }
  }
  return words;
}
const identifier = /^(?:[a-z_][\w$]*|"(?:[^"]|"")+")$/;
const expressions = new Set(['extract', 'substring', 'trim', 'overlay']);
const boundary = new Set([
  'where',
  'group',
  'having',
  'order',
  'limit',
  'offset',
  'returning',
  'set',
  'union',
  'except',
  'intersect',
  'window',
  'for',
  ';',
]);

// 识别每层查询自己的表列表。函数实参、VALUES、JOIN USING 的逗号属于内层。
function tables(template, check, fail, scopeModule) {
  const words = tokens(template, fail);
  if (
    !scopeModule &&
    words.some(
      (word, i) =>
        word.replaceAll('"', '') === 'set_config' ||
        word === 'reset' ||
        (word === 'set' &&
          ['local', 'session', 'role', 'accthub'].includes(words[i + 1]) &&
          words[i + 2] !== '=')
    )
  )
    fail('业务 SQL 不得改变数据库会话范围');
  const stack = [];
  let list;
  function target(i, write) {
    if (words[i] === 'only' || words[i] === 'lateral') i++;
    if (words[i] === '(') {
      if (!write && ['select', 'with', 'values', slot, '('].includes(words[i + 1])) return;
      i++;
    }
    while (identifier.test(words[i] ?? '') && words[i + 1] === '.') i += 2;
    if (!identifier.test(words[i] ?? '')) fail('业务 SQL 表名必须静态可见');
    check(words[i].replaceAll('"', ''), write);
  }
  for (const [i, word] of words.entries()) {
    const before = words[i - 1],
      next = words[i + 1];
    if (word === '(') {
      stack.push({ list, expression: expressions.has(before) });
      list = undefined;
    } else if (word === ')') list = stack.pop()?.list;
    else if (boundary.has(word)) list = undefined;
    else if (word === ',' && list) target(i + 1, list === 'truncate');
    else if (word === 'truncate') {
      list = 'truncate';
      target(i + (next === 'table' ? 2 : 1), true);
    } else if (word === 'update') {
      if (before === 'for' || before === 'key' || before === 'do' || before === 'then') continue;
      target(i + 1, true);
    } else if (word === 'insert' || word === 'merge' || word === 'delete') {
      if (before === 'then') continue;
      if (next !== (word === 'delete' ? 'from' : 'into')) fail('业务 SQL 写操作和表名必须位于同一模板');
      target(i + 2, true);
    } else if (word === 'from' || word === 'join' || word === 'using') {
      if (word === 'from' && (before === 'delete' || before === 'distinct' || stack.at(-1)?.expression))
        continue;
      if (word === 'using' && next === '(') continue;
      list = 'from';
      target(i + 1, false);
    }
  }
}
const named = (node, name) => ts.isIdentifier(node) && node.text === name;
function statement(node) {
  if (!node) return false;
  if (ts.isParenthesizedExpression(node)) return statement(node.expression);
  if (ts.isConditionalExpression(node)) return statement(node.whenTrue) && statement(node.whenFalse);
  return ts.isTaggedTemplateExpression(node) && named(node.tag, 'sql');
}

export function sqlGuard(source, owner, writers, readers) {
  const scopeModule = owner === 'packages/database' && /[/\\]scope\.ts$/.test(source.fileName);
  const passthrough = [];
  const imported = source.statements.some((s) => {
    if (!ts.isImportDeclaration(s) || s.moduleSpecifier.text !== 'drizzle-orm') return false;
    const bindings = s.importClause?.namedBindings;
    return (
      bindings &&
      ts.isNamedImports(bindings) &&
      bindings.elements.some((e) => named(e.name, 'sql') && !e.propertyName)
    );
  });
  return function visit(node) {
    function fail(reason) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      throw new Error([reason, source.fileName, line + 1].join(' '));
    }
    if (ts.isImportSpecifier(node) && node.propertyName?.text === 'sql' && node.name.text !== 'sql')
      fail('业务 SQL 标签需统一命名为 sql');
    if (ts.isElementAccessExpression(node) && named(node.expression, 'sql'))
      fail('业务 SQL 禁止动态选择构造器');
    if (ts.isPropertyAccessExpression(node) && named(node.expression, 'sql') && !named(node.name, 'join'))
      fail('业务 SQL 需要静态表名与参数绑定');
    if (ts.isVariableDeclaration(node) && node.initializer && named(node.initializer, 'sql'))
      fail('业务 SQL 标签不得再次绑定');
    // 租户代理将调用方已检查的 query 原样转入事务，不能在此处构造新查询。
    if (scopeModule && ts.isArrowFunction(node)) {
      const [param] = node.parameters;
      if (
        param &&
        ts.isIdentifier(param.name) &&
        /^Parameters<\w+\[['"]execute['"]\]>\[0\]$/.test(param.type?.getText(source) ?? '')
      ) {
        passthrough.push({ name: param.name.text, body: node.body });
      }
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const arg = node.arguments[0];
      if (
        ts.isPropertyAccessExpression(callee) &&
        named(callee.name, 'execute') &&
        !statement(arg) &&
        !passthrough.some(
          ({ name, body }) => node.pos >= body.pos && node.end <= body.end && arg && named(arg, name)
        )
      )
        fail('execute 必须直接使用 sql 模板或模板条件分支');
    }
    if (!ts.isTaggedTemplateExpression(node)) return;
    if (ts.isPropertyAccessExpression(node.tag) && named(node.tag.name, 'sql'))
      fail('业务 SQL 必须使用具名导入');
    if (!named(node.tag, 'sql')) return;
    if (!imported) fail('业务 SQL 必须使用 Drizzle 的 sql 标签');
    tables(
      node.template,
      (table, write) => {
        if (!Object.hasOwn(writers, table) || writers[table].includes(owner)) return;
        if (write || !readers[table]?.includes(owner)) fail(`跨域${write ? '写入' : '读取'}违规 → ${table}`);
      },
      fail,
      scopeModule
    );
  };
}
