/** Finds the named functions in a JavaScript file and measures each one from its syntax tree. */
import ts from "typescript";

export interface FunctionSpan {
  /** `append`, or `Archiver._append` for a class member. */
  readonly name: string;
  /** 1-based, inclusive. */
  readonly startLine: number;
  readonly endLine: number;
  /** UTF-16 offsets, the unit V8 coverage uses too. */
  readonly start: number;
  readonly end: number;
  /** Cyclomatic: 1 plus each decision point. Nested named functions count on their own. */
  readonly complexity: number;
  /** The first token offset of every line holding code, for line coverage. */
  readonly codeLineStarts: readonly number[];
}

type FunctionNode = ts.FunctionLikeDeclaration;

const DECISION_OPERATORS = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

function isDecision(node: ts.Node): boolean {
  switch (node.kind) {
    case ts.SyntaxKind.IfStatement:
    case ts.SyntaxKind.ForStatement:
    case ts.SyntaxKind.ForInStatement:
    case ts.SyntaxKind.ForOfStatement:
    case ts.SyntaxKind.WhileStatement:
    case ts.SyntaxKind.DoStatement:
    case ts.SyntaxKind.CaseClause:
    case ts.SyntaxKind.CatchClause:
    case ts.SyntaxKind.ConditionalExpression:
      return true;
    case ts.SyntaxKind.BinaryExpression:
      return DECISION_OPERATORS.has((node as ts.BinaryExpression).operatorToken.kind);
    default:
      return false;
  }
}

const propertyName = (name: ts.PropertyName | ts.BindingName | undefined, file: ts.SourceFile): string | undefined => {
  if (name === undefined) return undefined;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name)) return `[${name.expression.getText(file)}]`;
  return undefined;
};

/** The name a reader would use, or undefined for an anonymous callback, whose lines belong to its parent. */
function nameOf(node: FunctionNode, file: ts.SourceFile): string | undefined {
  const owner = ts.isClassLike(node.parent) ? (node.parent.name?.text ?? "(class)") : undefined;
  const member = (name: string): string => (owner === undefined ? name : `${owner}.${name}`);
  if (ts.isConstructorDeclaration(node)) return member("constructor");
  if (ts.isMethodDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node)) {
    const name = propertyName(node.name, file);
    return name === undefined ? undefined : member(name);
  }
  if (ts.isFunctionDeclaration(node)) return node.name?.text;
  if (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
    const parent = node.parent;
    if (ts.isVariableDeclaration(parent) && parent.initializer === node) return propertyName(parent.name, file);
    if (ts.isPropertyAssignment(parent) && parent.initializer === node) return propertyName(parent.name, file);
    if (ts.isPropertyDeclaration(parent) && parent.initializer === node) return member(propertyName(parent.name, file) ?? "?");
    if (ts.isBinaryExpression(parent) && parent.right === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      // `Thing.prototype.go = function () {}` and `exports.go = ...`
      const left = parent.left;
      if (ts.isPropertyAccessExpression(left)) return left.getText(file).replace(/\.prototype\./, ".");
      if (ts.isIdentifier(left)) return left.text;
    }
    if (ts.isFunctionExpression(node) && node.name !== undefined) return node.name.text;
  }
  return undefined;
}

export function listFunctions(source: string, fileName: string): FunctionSpan[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const spans: FunctionSpan[] = [];
  const named = new Set<ts.Node>();

  const collect = (node: ts.Node): void => {
    if (ts.isFunctionLike(node) && "body" in node && node.body !== undefined && nameOf(node, file) !== undefined) named.add(node);
    ts.forEachChild(node, collect);
  };
  collect(file);

  for (const node of named) {
    const fn = node as FunctionNode;
    let decisions = 0;
    const lineStarts = new Map<number, number>();
    const visit = (child: ts.Node): void => {
      if (child !== node && named.has(child)) return; // Measured as its own function.
      // TypeScript attaches JSDoc comments to nodes in JavaScript files. They are not code.
      if (child.kind >= ts.SyntaxKind.FirstJSDocNode && child.kind <= ts.SyntaxKind.LastJSDocNode) return;
      if (isDecision(child)) decisions += 1;
      if (child.getChildCount(file) === 0 && child.kind !== ts.SyntaxKind.EndOfFileToken) {
        const offset = child.getStart(file);
        const line = file.getLineAndCharacterOfPosition(offset).line;
        if (!lineStarts.has(line)) lineStarts.set(line, offset);
      }
      for (const grandchild of child.getChildren(file)) visit(grandchild);
    };
    visit(node);
    const start = fn.getStart(file);
    // V8's range for a function starts at `function` or the name, after `export` and other modifiers.
    // Measuring the first line at the body keeps it from being credited to the code around it.
    const firstLine = file.getLineAndCharacterOfPosition(start).line;
    const body = fn.body;
    if (body !== undefined && file.getLineAndCharacterOfPosition(body.getStart(file)).line === firstLine) lineStarts.set(firstLine, body.getStart(file));
    spans.push({
      name: nameOf(fn, file) ?? "?",
      startLine: file.getLineAndCharacterOfPosition(start).line + 1,
      endLine: file.getLineAndCharacterOfPosition(fn.getEnd()).line + 1,
      start,
      end: fn.getEnd(),
      complexity: 1 + decisions,
      codeLineStarts: [...lineStarts.values()].sort((a, b) => a - b),
    });
  }
  return spans.sort((a, b) => a.start - b.start);
}
