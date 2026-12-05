/* 段顺序安全检查：列出 dist/index.js 里会在模块加载时执行的顶层语句，
   并判断它们引用的顶层绑定是否在引用点之后才初始化（TDZ 风险）。
   用法：node scripts/region-order-check.cjs [file]（默认 dist/index.js） */
const fs = require("fs");
const path = require("path");
const { parseAst } = require("rolldown/parseAst");

const file = process.argv[2] || path.join(__dirname, "..", "dist", "index.js");
const code = fs.readFileSync(file, "utf8");
const program = parseAst(code);

const lineStarts = [0];
for (let i = 0; i < code.length; i++) if (code[i] === "\n") lineStarts.push(i + 1);
const lineOf = (pos) => {
  let lo = 0, hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= pos) lo = mid; else hi = mid - 1;
  }
  return lo + 1;
};

const regions = [];
const regionRe = /^\/\/#region (.*)$/gm;
let m;
while ((m = regionRe.exec(code))) regions.push({ name: m[1].trim(), start: m.index });
const regionOf = (pos) => {
  let name = "(header/tail)";
  for (const r of regions) if (pos >= r.start) name = r.name;
  return name;
};

const isFunctionExpr = (node) =>
  !!node && (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression");

/** 初始化是否「只含字面量或纯函数调用」：不会在加载期访问其它绑定。 */
const pureExpr = (node) => {
  if (!node) return true;
  if (isFunctionExpr(node)) return true;
  if (node.type === "Literal") return true;
  if (node.type === "TemplateLiteral") return node.expressions.length === 0;
  if (node.type === "ArrayExpression") return (node.elements || []).every((e) => pureExpr(e));
  if (node.type === "ObjectExpression")
    return (node.properties || []).every((p) => p.type === "Property" && !p.computed && pureExpr(p.value));
  if (node.type === "UnaryExpression") return pureExpr(node.argument);
  const before = code.slice(Math.max(0, node.start - 24), node.start);
  if (before.includes("@__PURE__")) return true;
  return false;
};

const patternNames = (pat, out = []) => {
  if (!pat) return out;
  if (pat.type === "Identifier") out.push(pat.name);
  else if (pat.type === "ObjectPattern") for (const p of pat.properties) patternNames(p.value ?? p.argument, out);
  else if (pat.type === "ArrayPattern") for (const e of pat.elements) patternNames(e, out);
  else if (pat.type === "AssignmentPattern") patternNames(pat.left, out);
  else if (pat.type === "RestElement") patternNames(pat.argument, out);
  return out;
};

const defs = new Map();
for (const stmt of program.body) {
  const add = (name, pos) => { if (name && !defs.has(name)) defs.set(name, { pos, line: lineOf(pos) }); };
  if (stmt.type === "ImportDeclaration") {
    for (const s of stmt.specifiers) add(s.local.name, 0);
    continue;
  }
  const decl = stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration" ? stmt.declaration : stmt;
  if (!decl) continue;
  if (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") add(decl.id && decl.id.name, decl.start);
  if (decl.type === "VariableDeclaration") for (const d of decl.declarations) for (const n of patternNames(d.id)) add(n, decl.start);
}

const SKIP_KEYS = new Set(["type", "start", "end", "loc", "range", "raw", "value", "name", "kind", "operator", "sourceType", "hashbang"]);
const collectRefs = (node, out) => {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { for (const n of node) collectRefs(n, out); return out; }
  if (node.type === "Identifier") { out.push(node); return out; }
  for (const [k, v] of Object.entries(node)) {
    if (SKIP_KEYS.has(k)) continue;
    if (k === "id" || k === "local" || k === "imported") continue;
    if (k === "property" && !node.computed) continue;
    if (k === "key" && !node.computed) continue;
    if (k === "label") continue;
    collectRefs(v, out);
  }
  return out;
};

const stats = { pureDecl: 0, funcDeclExpr: 0, exec: [], tdz: 0 };
for (const stmt of program.body) {
  if (stmt.type === "ImportDeclaration" || stmt.type === "FunctionDeclaration" || stmt.type === "ClassDeclaration") continue;
  if (stmt.type === "ExportNamedDeclaration" && !stmt.declaration) continue;
  if (stmt.type === "EmptyStatement") continue;
  const target = stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration" ? stmt.declaration : stmt;
  if (!target) continue;
  if (target.type === "VariableDeclaration") {
    const inits = target.declarations.map((d) => d.init).filter(Boolean);
    if (inits.every((i) => isFunctionExpr(i))) { stats.funcDeclExpr++; continue; }
    if (inits.every((i) => pureExpr(i))) { stats.pureDecl++; continue; }
  }
  const hits = [];
  for (const id of collectRefs(target, [])) {
    const d = defs.get(id.name);
    if (!d || d.pos === 0) continue;
    if (d.pos > target.start) hits.push(id.name + "@L" + d.line + "(" + regionOf(d.pos) + ")");
  }
  if (hits.length) stats.tdz++;
  stats.exec.push({ line: lineOf(target.start), region: regionOf(target.start), head: code.slice(target.start, Math.min(target.end, target.start + 200)).split("\n")[0].replace(/\s+/g, " ").slice(0, 120), refs: [...new Set(hits)] });
}

console.log("file:", path.relative(process.cwd(), file), "| regions:", regions.length);
console.log("顶层语句总计:", program.body.length);
console.log("加载期求值的语句:", stats.exec.length, "条（其中函数表达式赋值", stats.funcDeclExpr, "条、纯字面量/纯调用初始化", stats.pureDecl, "条不计）");
console.log("引用到「尚未初始化」顶层绑定的:", stats.tdz, "条");
for (const e of stats.exec) {
  console.log(`L${e.line} [${e.region}] ${e.head}${e.refs.length ? "   <-- " + e.refs.join(", ") : ""}`);
}
