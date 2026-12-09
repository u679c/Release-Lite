window.ReleaseLite.projectDiagnosticSummary = (() => {
  const rules = [
    // ==================== 未使用变量 ====================
    [/^['"](.+?)['"] is (?:assigned a value|defined|declared|imported) but (?:never (?:used|read)|its value is never read)\b/, (name) => `${name} 已声明但未使用`],

    [/^All imports in import declaration are unused/, () => `存在未使用的导入`],

    [/^Unused (?:variable|import|parameter):?\s*['"]?([^'"\r\n]+)['"]?/, (name) => `${name} 未使用`],

    // ==================== 模块与导入 ====================
    [/^(?:Cannot find module|Module not found: (?:Error: )?Can't resolve) ['"]([^'"\r\n]+)['"]/, (name) => `找不到模块 ${name}`],

    [/^Failed to resolve import ['"]([^'"\r\n]+)['"]/, (name) => `无法解析导入 ${name}`],

    [/^Could not resolve ['"]([^'"\r\n]+)['"]/, (name) => `无法解析模块 ${name}`],

    [/^Could not find a declaration file for module ['"]([^'"\r\n]+)['"]/, (name) => `模块 ${name} 缺少类型声明文件`],

    [/^Cannot find type definition file for ['"]([^'"\r\n]+)['"]/, (name) => `找不到 ${name} 的类型定义文件`],

    [/^Module .+ has no exported member ['"]([^'"\r\n]+)['"]/, (name) => `模块未导出 ${name}`],

    [/^Module .+ has no default export/, () => `模块没有默认导出`],

    [/^Module .+ declares ['"](.+?)['"] locally, but it is not exported/, (name) => `${name} 已声明但未导出`],

    [/^export ['"](.+?)['"].*was not found in ['"](.+?)['"]/, (name, module) => `模块 ${module} 未导出 ${name}`],

    [/^Cannot use import statement outside a module/, () => `不能在非模块环境中使用 import`],

    [/^File ['"](.+?)['"] is not a module/, (name) => `${name} 不是有效模块`],

    // ==================== 变量与声明 ====================
    [/^Cannot find name ['"]([^'"\r\n]+)['"]/, (name) => `找不到 ${name}`],

    [/^['"](.+?)['"] is not defined/, (name) => `${name} 未定义`],

    [/^Cannot redeclare block-scoped variable ['"](.+?)['"]/, (name) => `变量 ${name} 被重复声明`],

    [/^Duplicate identifier ['"](.+?)['"]/, (name) => `${name} 重复定义`],

    [/^Identifier ['"](.+?)['"] has already been declared/, (name) => `${name} 已被声明`],

    [/^Block-scoped variable ['"](.+?)['"] used before its declaration/, (name) => `${name} 在声明前被使用`],

    [/^Variable ['"](.+?)['"] is used before being assigned/, (name) => `${name} 在赋值前被使用`],

    [/^Cannot assign to ['"](.+?)['"] because it is a constant/, (name) => `不能修改常量 ${name}`],

    [/^Cannot assign to ['"](.+?)['"] because it is a read-only property/, (name) => `不能修改只读属性 ${name}`],

    [/^Assignment to constant variable/, () => `不能对常量重新赋值`],

    // ==================== 类型检查 ====================
    [/^Property ['"]([^'"\r\n]+)['"] does not exist on type ['"](.+)['"]\.?(?:[ \t]+TS\d+)?(?=\r?\n|$)/, (name, type) => `类型 ${type} 没有属性 ${name}`],

    [/^Type ['"](.+?)['"] is not assignable to type ['"](.+)['"]\.?(?:[ \t]+TS\d+)?(?=\r?\n|$)/, (actual, expected) => `不能将类型 ${actual} 赋给 ${expected}`],

    [
      /^Argument of type ['"](.+?)['"] is not assignable to parameter of type ['"](.+)['"]\.?(?:[ \t]+TS\d+)?(?=\r?\n|$)/,
      (actual, expected) => `参数类型应为 ${expected}，实际为 ${actual}`,
    ],

    [/^Property ['"](.+?)['"] is missing in type ['"](.+?)['"] but required in type ['"](.+?)['"]/, (name, actual, expected) => `${actual} 缺少 ${expected} 要求的属性 ${name}`],

    [
      /^Type ['"](.+?)['"] is missing the following properties from type ['"](.+?)['"]: (.+)/,
      (actual, expected, properties) => `${actual} 缺少 ${expected} 要求的属性：${properties}`,
    ],

    [/^Object literal may only specify known properties, and ['"](.+?)['"] does not exist in type ['"](.+?)['"]/, (name, type) => `类型 ${type} 不支持属性 ${name}`],

    [/^Parameter ['"](.+?)['"] implicitly has an ['"]any['"] type/, (name) => `参数 ${name} 隐式使用了 any 类型`],

    [/^Variable ['"](.+?)['"] implicitly has an ['"]any['"] type/, (name) => `变量 ${name} 隐式使用了 any 类型`],

    [/^Binding element ['"](.+?)['"] implicitly has an ['"]any['"] type/, (name) => `解构变量 ${name} 隐式使用了 any 类型`],

    [/^Unexpected any\. Specify a different type/, () => `不应使用 any，请指定明确类型`],

    [/^Element implicitly has an ['"]any['"] type/, () => `索引访问缺少明确的类型定义`],

    [/^Type ['"](.+?)['"] cannot be used as an index type/, (type) => `${type} 不能作为索引类型`],

    [/^Type ['"](.+?)['"] is not an array type/, (type) => `${type} 不是数组类型`],

    [/^Type ['"](.+?)['"] is not generic/, (type) => `${type} 不是泛型类型`],

    [/^Generic type ['"](.+?)['"] requires (\d+) type argument\(s\)/, (type, count) => `泛型 ${type} 需要 ${count} 个类型参数`],

    [/^Type ['"](.+?)['"] does not satisfy the constraint ['"](.+?)['"]/, (type, constraint) => `类型 ${type} 不满足泛型约束 ${constraint}`],

    [/^Conversion of type ['"](.+?)['"] to type ['"](.+?)['"] may be a mistake/, (actual, expected) => `${actual} 转换为 ${expected} 可能不安全`],

    [/^Spread types may only be created from object types/, () => `展开运算符只能用于此处的对象类型`],

    [/^Type instantiation is excessively deep and possibly infinite/, () => `类型实例化过深，可能存在无限递归`],

    [/^This condition will always return/, () => `该条件判断的结果始终不变`],

    [/^This comparison appears to be unintentional/, () => `比较的类型不兼容，可能存在错误`],

    // ==================== 空值检查 ====================
    [/^['"](.+?)['"] is possibly ['"]?(null or undefined|undefined|null)['"]?/, (name, type) => `${name} 可能为 ${type}`],

    [/^Object is possibly ['"]?(null or undefined|undefined|null)['"]?/, (type) => `对象可能为 ${type}`],

    [/^Cannot read properties of (undefined|null) \(reading ['"](.+?)['"]\)/, (type, name) => `无法读取 ${type} 的属性 ${name}`],

    [/^Cannot set properties of (undefined|null) \(setting ['"](.+?)['"]\)/, (type, name) => `无法设置 ${type} 的属性 ${name}`],

    // ==================== 函数与参数 ====================
    [/^Expected (\d+(?:-\d+)?) arguments?, but got (\d+)/, (expected, actual) => `需要 ${expected} 个参数，实际传入 ${actual} 个`],

    [/^Expected at least (\d+) arguments?, but got (\d+)/, (expected, actual) => `至少需要 ${expected} 个参数，实际传入 ${actual} 个`],

    [/^An argument for ['"](.+?)['"] was not provided/, (name) => `缺少参数 ${name}`],

    [/^No overload matches this call/, () => `没有匹配的函数重载`],

    [/^This expression is not callable/, () => `该表达式不可调用`],

    [/^This expression is not constructable/, () => `该表达式不能作为构造函数`],

    [/^(.+?) is not a function\b/, (name) => `${name} 不是函数`],

    [/^(.+?) is not a constructor\b/, (name) => `${name} 不是构造函数`],

    [/^Not all code paths return a value/, () => `部分代码路径缺少返回值`],

    [/^Function lacks ending return statement/, () => `函数缺少返回语句`],

    [/^A function whose declared type is .+ must return a value/, () => `函数必须返回声明类型的值`],

    [/^A required parameter cannot follow an optional parameter/, () => `必填参数不能位于可选参数之后`],

    [/^Duplicate function implementation/, () => `函数存在重复实现`],

    [/^Unreachable code detected/, () => `存在不可执行的代码`],

    // ==================== 类与接口 ====================
    [/^Class ['"](.+?)['"] incorrectly implements interface ['"](.+?)['"]/, (name, type) => `类 ${name} 未正确实现接口 ${type}`],

    [/^Class ['"](.+?)['"] incorrectly extends base class ['"](.+?)['"]/, (name, type) => `类 ${name} 未正确继承 ${type}`],

    [/^Property ['"](.+?)['"] has no initializer and is not definitely assigned in the constructor/, (name) => `属性 ${name} 未初始化`],

    [/^Property ['"](.+?)['"] is private/, (name) => `属性 ${name} 为私有属性，无法访问`],

    [/^Property ['"](.+?)['"] is protected/, (name) => `属性 ${name} 为受保护属性`],

    [/^Cannot create an instance of an abstract class/, () => `不能直接实例化抽象类`],

    [/^Interface ['"](.+?)['"] incorrectly extends interface ['"](.+?)['"]/, (name, type) => `接口 ${name} 未正确继承 ${type}`],

    // ==================== 语法错误 ====================
    [/^['"](.+?)['"] expected/, (token) => `缺少 ${token}`],

    [/^Unexpected token(?:[:\s]+(.+))?/, (token) => (token ? `存在意外的语法标记：${token}` : `存在意外的语法标记`)],

    [/^Unexpected identifier(?:[:\s]+(.+))?/, (name) => (name ? `存在意外的标识符：${name}` : `存在意外的标识符`)],

    [/^Unexpected end of (?:input|file)/, () => `代码意外结束，可能缺少闭合符号`],

    [/^Expression expected/, () => `缺少表达式`],

    [/^Declaration or statement expected/, () => `缺少有效的声明或语句`],

    [/^Identifier expected/, () => `缺少标识符`],

    [/^Type expected/, () => `缺少类型声明`],

    [/^Unterminated string literal/, () => `字符串未闭合`],

    [/^Unterminated template literal/, () => `模板字符串未闭合`],

    [/^Unterminated regular expression/, () => `正则表达式未闭合`],

    [/^Missing semicolon/, () => `缺少分号`],

    [/^Invalid character/, () => `存在非法字符`],

    [/^Missing initializer in const declaration/, () => `常量声明缺少初始值`],

    // ==================== React / JSX ====================
    [/^JSX element ['"](.+?)['"] has no corresponding closing tag/, (name) => `JSX 标签 ${name} 未闭合`],

    [/^Expected corresponding JSX closing tag for ['"](.+?)['"]/, (name) => `缺少 ${name} 对应的闭合标签`],

    [/^JSX expressions must have one parent element/, () => `JSX 表达式必须具有单个根元素`],

    [/^Cannot use JSX unless the ['"]--jsx['"] flag is provided/, () => `TypeScript 未启用 JSX 配置`],

    [/^['"](.+?)['"] cannot be used as a JSX component/, (name) => `${name} 不能作为 JSX 组件使用`],

    [/^JSX element implicitly has type ['"]any['"]/, () => `JSX 元素缺少类型定义`],

    [/^React Hook ['"](.+?)['"] is called conditionally/, (name) => `Hook ${name} 不应在条件语句中调用`],

    [/^React Hook ['"](.+?)['"] has (?:a )?missing dependenc(?:y|ies): (.+)/, (name, dependencies) => `Hook ${name} 缺少依赖项：${dependencies}`],

    [/^React Hook ['"](.+?)['"] is called in function ['"](.+?)['"]/, (hook, name) => `Hook ${hook} 在 ${name} 中被不规范地调用`],

    [/^React Hook ['"](.+?)['"] cannot be called inside a callback/, (name) => `Hook ${name} 不能在回调函数中调用`],

    [/^Missing ['"]key['"] prop for element in iterator/, () => `列表元素缺少 key 属性`],

    [/^Each child in a list should have a unique ['"]key['"] prop/, () => `列表元素需要唯一的 key 属性`],

    // ==================== ESLint ====================
    [/^Unexpected console statement/, () => `存在不规范的 console 调用`],

    [/^Unexpected ['"]debugger['"] statement/, () => `存在 debugger 调试语句`],

    [/^Unexpected var, use let or const instead/, () => `请使用 let 或 const 替代 var`],

    [/^['"](.+?)['"] is never reassigned\. Use ['"]const['"] instead/, (name) => `${name} 未被重新赋值，建议使用 const`],

    [/^Expected ['"](.+?)['"] and instead saw ['"](.+?)['"]/, (expected, actual) => `应使用 ${expected}，而不是 ${actual}`],

    [/^Unexpected empty (?:block|function|method)/, () => `存在空代码块或空函数`],

    [/^Unexpected alert/, () => `存在不规范的 alert 调用`],

    [/^Unexpected use of ['"](.+?)['"]/, (name) => `不应使用 ${name}`],

    [/^Unexpected lexical declaration in case block/, () => `case 分支中的变量声明需要独立作用域`],

    [/^Unexpected mix of ['"](.+?)['"] and ['"](.+?)['"]/, (a, b) => `不应混用 ${a} 和 ${b} 运算符`],

    [/^Missing return type on function/, () => `函数缺少返回类型声明`],

    [/^Unsafe assignment of an? .+ value/, () => `存在不安全的类型赋值`],

    [/^Unsafe member access (.+)/, (detail) => `存在不安全的属性访问：${detail}`],

    [/^Unsafe call of an? .+ typed value/, () => `存在不安全的函数调用`],

    [/^Promises must be awaited/, () => `Promise 缺少 await 或异常处理`],

    [/^Async (?:function|method|arrow function).+has no ['"]await['"] expression/, () => `异步函数中没有 await 表达式`],

    [/^Expected an assignment or function call and instead saw an expression/, () => `存在无实际作用的表达式`],

    [/^Do not use Array index in keys/, () => `不建议使用数组下标作为 key`],

    // ==================== Webpack / Vite ====================
    [/^Module parse failed: (.+)/, (detail) => `模块解析失败：${detail}`],

    [/^Module build failed[^\r\n]*(?:\r?\n[ \t]*)?(?:SyntaxError|Unexpected token)/, () => `模块存在语法错误，构建失败`],

    [/^Module build failed\b/, () => `模块构建失败`],

    [/^You may need an appropriate loader/, () => `缺少对应文件类型的 Webpack Loader`],

    [/^Module not found\b/, () => `找不到依赖模块`],

    [/^Circular dependency detected/, () => `检测到循环依赖`],

    [/^Conflicting order between:/, () => `CSS 模块加载顺序存在冲突`],

    [/^Conflicting order\b/, () => `模块加载顺序存在冲突`],

    [/^Multiple assets emit different content to the same filename/, () => `多个构建产物的输出文件名冲突`],

    [/^Critical dependency: the request of a dependency is an expression/, () => `动态依赖路径无法被静态分析`],

    [/^Critical dependency:/, () => `存在无法被正确分析的依赖`],

    [/^asset size limit:/i, () => `构建产物体积超过限制`],

    [/^entrypoint size limit:/i, () => `入口文件体积超过限制`],

    [/^Some chunks are larger than (.+)/, (size) => `部分构建分包体积过大：${size}`],

    [/^Failed to parse source for import analysis/, () => `源码解析失败，无法分析模块导入`],

    [/^Transform failed with (\d+) errors?/, (count) => `代码转换失败，存在 ${count} 个错误`],

    [/^Top-level await is not available/, () => `当前构建目标不支持顶层 await`],

    // ==================== CSS / Sass / Less ====================
    [/^Undefined variable\b[:.]?\s*(.*)/, (name) => (name ? `样式变量 ${name} 未定义` : `样式变量未定义`)],

    [/^Undefined mixin/, () => `Sass Mixin 未定义`],

    [/^Can't find stylesheet to import/, () => `找不到需要导入的样式文件`],

    [/^Unknown word\b/, () => `CSS 存在无法识别的语法`],

    [/^Unknown property ['"](.+?)['"]/, (name) => `无法识别的 CSS 属性 ${name}`],

    [/^Unclosed block/, () => `CSS 代码块未闭合`],

    [/^Unclosed bracket/, () => `CSS 括号未闭合`],

    [/^Unclosed comment/, () => `注释未闭合`],

    [/^Expected selector/, () => `缺少 CSS 选择器`],

    [/^Expected declaration/, () => `缺少有效的 CSS 声明`],

    // ==================== Node.js / 构建环境 ====================
    [/^ENOENT: no such file or directory.*['"](.+?)['"]/, (name) => `文件或目录不存在：${name}`],

    [/^EACCES: permission denied/, () => `没有文件访问权限`],

    [/^EPERM: operation not permitted/, () => `当前操作没有足够权限`],

    [/^ENOSPC:/, () => `磁盘空间不足或系统资源达到限制`],

    [/^EADDRINUSE: address already in use.*:(\d+)/, (port) => `端口 ${port} 已被占用`],

    [/^JavaScript heap out of memory/, () => `Node.js 堆内存不足`],

    [/^Maximum call stack size exceeded/, () => `调用栈溢出，可能存在无限递归`],

    [/^EMFILE: too many open files/, () => `打开的文件数量超过系统限制`],

    [/^ECONNREFUSED/, () => `网络连接被拒绝`],

    [/^ETIMEDOUT/, () => `网络连接超时`],

    [/^ECONNRESET/, () => `网络连接被重置`],

    // ==================== 通用诊断 ====================
    [/^Parsing error:\s*(.+)/, (detail) => `语法解析错误：${detail}`],

    [/^SyntaxError:\s*(.+)/, (detail) => `语法错误：${detail}`],

    [/^TypeError:\s*(.+)/, (detail) => `类型错误：${detail}`],

    [/^ReferenceError:\s*(.+)/, (detail) => `引用错误：${detail}`],

    [/^RangeError:\s*(.+)/, (detail) => `数值或范围错误：${detail}`],

    [/^(.+?) is deprecated\b/, (name) => `${name} 已弃用`],
  ];

  return function projectDiagnosticSummary(item) {
    if (typeof item?.message !== "string") {
      return item?.message ?? "";
    }

    const message = item.message.replace(/^TS\d+:\s*/, "").trim();

    const webpackDetail = /^(?:ERROR|WARNING) in /.test(message) && typeof item.raw === "string"
      ? item.raw.trimStart().replace(/^(?:ERROR|WARNING) in [^\r\n]*(?:\r?\n|$)/, "").trimStart()
      : "";

    const sources = webpackDetail
      ? [webpackDetail, webpackDetail.match(/^Module not found: .+$/m)?.[0], message]
      : [message];

    for (const source of sources) {
      if (!source) continue;
      for (const [pattern, format] of rules) {
        const match = source.match(pattern);
        if (match) return format(...match.slice(1));
      }
    }

    return item.message;
  };
})();

window.ReleaseLite.projectDiagnosticMetadata = (item) => {
  const { message } = item;
  const raw = item.raw || "";
  const code = message.match(/^(TS\d+):|[ \t]+(TS\d+)\s*$/);
  if (code || /^TypeScript error in /m.test(raw)) {
    return { source: "TypeScript", rule: code?.[1] || code?.[2] };
  }
  const lintLine = raw.match(/^\s*Line \d+(?::\d+)?:[^\r\n]*$/m);
  if (lintLine) {
    const rule = lintLine[0].trimEnd().match(/[ \t]{2,}((?:@?[\w-]+\/)*[\w-]+)$/)?.[1];
    return { source: "ESLint", rule };
  }
  if (/^(?:ERROR|WARNING) in /.test(message)) return { source: "webpack" };
  return {};
};
