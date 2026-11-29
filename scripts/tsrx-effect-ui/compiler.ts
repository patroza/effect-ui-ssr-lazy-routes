import { analyzeTsrx, isLayoutWhitespace, parseModule } from "@tsrx/core"

export interface CompileOptions {
  /** Identifier in scope that provides the `@effect/ui` `Html.H<Msg>` builder (default: `"h"`). */
  readonly helperName?: string
}

export interface CompileResult {
  readonly code: string
  readonly filename: string
}

interface AstNode {
  readonly type: string
  readonly start?: number
  readonly end?: number
}

interface PositionedNode extends AstNode {
  readonly start: number
  readonly end: number
}

interface IdentifierNode extends PositionedNode {
  readonly type: "Identifier"
  readonly name: string
}

interface LiteralNode extends PositionedNode {
  readonly type: "Literal"
  readonly value: string | number | boolean | null | RegExp | bigint
  readonly raw?: string
}

interface JSXIdentifierNode extends PositionedNode {
  readonly type: "JSXIdentifier"
  readonly name: string
}

interface JSXNamespacedNameNode extends PositionedNode {
  readonly type: "JSXNamespacedName"
  readonly namespace: JSXIdentifierNode
  readonly name: JSXIdentifierNode
}

interface JSXMemberExpressionNode extends PositionedNode {
  readonly type: "JSXMemberExpression"
  readonly object: JSXIdentifierNode | JSXMemberExpressionNode
  readonly property: JSXIdentifierNode
}

type JSXTagNameNode = JSXIdentifierNode | JSXNamespacedNameNode | JSXMemberExpressionNode

interface JSXExpressionContainerNode extends PositionedNode {
  readonly type: "JSXExpressionContainer"
  readonly expression: PositionedNode
}

interface JSXAttributeNode extends PositionedNode {
  readonly type: "JSXAttribute"
  readonly name: JSXIdentifierNode | JSXNamespacedNameNode
  readonly value: LiteralNode | JSXExpressionContainerNode | null
}

interface JSXSpreadAttributeNode extends PositionedNode {
  readonly type: "JSXSpreadAttribute"
  readonly argument: PositionedNode
}

interface JSXOpeningElementNode extends PositionedNode {
  readonly type: "JSXOpeningElement"
  readonly name: JSXTagNameNode
  readonly attributes: ReadonlyArray<JSXAttributeNode | JSXSpreadAttributeNode>
  readonly selfClosing: boolean
}

interface JSXTextNode extends PositionedNode {
  readonly type: "JSXText"
  readonly value: string
  readonly raw?: string
}

interface JSXElementNode extends PositionedNode {
  readonly type: "JSXElement"
  readonly openingElement: JSXOpeningElementNode
  readonly children: ReadonlyArray<PositionedNode>
}

interface JSXFragmentNode extends PositionedNode {
  readonly type: "JSXFragment"
  readonly children: ReadonlyArray<PositionedNode>
}

interface BlockStatementNode extends PositionedNode {
  readonly type: "BlockStatement"
  readonly body: ReadonlyArray<PositionedNode>
}

interface ExpressionStatementNode extends PositionedNode {
  readonly type: "ExpressionStatement"
  readonly expression: PositionedNode
}

interface JSXCodeBlockNode extends PositionedNode {
  readonly type: "JSXCodeBlock"
  readonly body: ReadonlyArray<PositionedNode>
  readonly render?: PositionedNode | null | undefined
}

interface JSXIfExpressionNode extends PositionedNode {
  readonly type: "JSXIfExpression"
  readonly test: PositionedNode
  readonly consequent: BlockStatementNode
  readonly alternate?: IfStatementNode | JSXIfExpressionNode | BlockStatementNode | null | undefined
}

interface IfStatementNode extends PositionedNode {
  readonly type: "IfStatement"
  readonly test: PositionedNode
  readonly consequent: BlockStatementNode
  readonly alternate?: IfStatementNode | JSXIfExpressionNode | BlockStatementNode | null | undefined
}

interface VariableDeclaratorNode extends PositionedNode {
  readonly type: "VariableDeclarator"
  readonly id: PositionedNode
  readonly init?: PositionedNode | null | undefined
}

interface VariableDeclarationNode extends PositionedNode {
  readonly type: "VariableDeclaration"
  readonly declarations: ReadonlyArray<VariableDeclaratorNode>
  readonly kind: string
}

interface JSXForExpressionNode extends PositionedNode {
  readonly type: "JSXForExpression"
  readonly left: VariableDeclarationNode | PositionedNode
  readonly right: PositionedNode
  readonly index?: IdentifierNode | null | undefined
  readonly key?: PositionedNode | null | undefined
  readonly body: BlockStatementNode
  readonly empty?: BlockStatementNode | null | undefined
}

interface ArrowFunctionExpressionNode extends PositionedNode {
  readonly type: "ArrowFunctionExpression"
  readonly body: PositionedNode
}

interface Replacement {
  readonly start: number
  readonly end: number
  readonly text: string
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null

const isPositionedNode = (value: unknown): value is PositionedNode =>
  isRecord(value) &&
  typeof value["type"] === "string" &&
  typeof value["start"] === "number" &&
  typeof value["end"] === "number"

const isNodeOfType = <T extends PositionedNode>(value: unknown, type: T["type"]): value is T =>
  isPositionedNode(value) && value.type === type

const isJSXElement = (value: unknown): value is JSXElementNode => isNodeOfType<JSXElementNode>(value, "JSXElement")
const isJSXFragment = (value: unknown): value is JSXFragmentNode => isNodeOfType<JSXFragmentNode>(value, "JSXFragment")
const isJSXCodeBlock = (value: unknown): value is JSXCodeBlockNode =>
  isNodeOfType<JSXCodeBlockNode>(value, "JSXCodeBlock")
const isJSXIfExpression = (value: unknown): value is JSXIfExpressionNode =>
  isNodeOfType<JSXIfExpressionNode>(value, "JSXIfExpression")
const isIfStatement = (value: unknown): value is IfStatementNode => isNodeOfType<IfStatementNode>(value, "IfStatement")
const isJSXForExpression = (value: unknown): value is JSXForExpressionNode =>
  isNodeOfType<JSXForExpressionNode>(value, "JSXForExpression")
const isJSXText = (value: unknown): value is JSXTextNode => isNodeOfType<JSXTextNode>(value, "JSXText")
const isJSXExpressionContainer = (value: unknown): value is JSXExpressionContainerNode =>
  isNodeOfType<JSXExpressionContainerNode>(value, "JSXExpressionContainer")
const isJSXAttribute = (value: unknown): value is JSXAttributeNode =>
  isNodeOfType<JSXAttributeNode>(value, "JSXAttribute")
const isJSXIdentifier = (value: unknown): value is JSXIdentifierNode =>
  isNodeOfType<JSXIdentifierNode>(value, "JSXIdentifier")
const isJSXNamespacedName = (value: unknown): value is JSXNamespacedNameNode =>
  isNodeOfType<JSXNamespacedNameNode>(value, "JSXNamespacedName")
const isJSXMemberExpression = (value: unknown): value is JSXMemberExpressionNode =>
  isNodeOfType<JSXMemberExpressionNode>(value, "JSXMemberExpression")
const isLiteral = (value: unknown): value is LiteralNode => isNodeOfType<LiteralNode>(value, "Literal")
const isBlockStatement = (value: unknown): value is BlockStatementNode =>
  isNodeOfType<BlockStatementNode>(value, "BlockStatement")
const isExpressionStatement = (value: unknown): value is ExpressionStatementNode =>
  isNodeOfType<ExpressionStatementNode>(value, "ExpressionStatement")
const isVariableDeclaration = (value: unknown): value is VariableDeclarationNode =>
  isNodeOfType<VariableDeclarationNode>(value, "VariableDeclaration")
const isArrowFunctionExpression = (value: unknown): value is ArrowFunctionExpressionNode =>
  isNodeOfType<ArrowFunctionExpressionNode>(value, "ArrowFunctionExpression")

const isTsrxOutputNode = (node: PositionedNode): boolean =>
  node.type === "JSXElement" ||
  node.type === "JSXFragment" ||
  node.type === "JSXCodeBlock" ||
  node.type === "JSXIfExpression" ||
  node.type === "JSXForExpression"

const SKIP_KEYS = new Set(["loc", "start", "end", "metadata", "comments", "tokens", "type"])

const applyReplacements = (
  source: string,
  rangeStart: number,
  rangeEnd: number,
  replacements: ReadonlyArray<Replacement>
): string => {
  if (replacements.length === 0) return source.slice(rangeStart, rangeEnd)
  const sorted = [...replacements].sort((a, b) => a.start - b.start)
  let out = ""
  let cursor = rangeStart
  for (const rep of sorted) {
    if (rep.start < cursor) continue
    out += source.slice(cursor, rep.start)
    out += rep.text
    cursor = rep.end
  }
  out += source.slice(cursor, rangeEnd)
  return out
}

const normalizeJsxText = (raw: string): string | null => {
  if (isLayoutWhitespace(raw)) return null
  if (!raw.includes("\n") && !raw.includes("\r")) {
    return raw.length === 0 ? null : raw
  }
  const lines = raw.split(/\r\n|\n|\r/)
  const cleaned: Array<string> = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ""
    const trimmed = i === 0 ? line.trimEnd() : i === lines.length - 1 ? line.trimStart() : line.trim()
    if (trimmed.length > 0) cleaned.push(trimmed)
  }
  if (cleaned.length === 0) return null
  return cleaned.join(" ")
}

const formatTagName = (name: JSXTagNameNode): string => {
  if (isJSXIdentifier(name)) return name.name
  if (isJSXNamespacedName(name)) return `${name.namespace.name}:${name.name.name}`
  return `${formatTagName(name.object)}.${name.property.name}`
}

const isComponentTagName = (name: JSXTagNameNode): boolean => {
  if (isJSXMemberExpression(name)) return true
  if (isJSXIdentifier(name)) return /^[A-Z]/.test(name.name)
  return false
}

const isValidIdentifier = (name: string): boolean => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)

const formatObjectKey = (name: string): string => (isValidIdentifier(name) ? name : JSON.stringify(name))

function emitInRange(source: string, node: PositionedNode, h: string): string {
  if (isTsrxOutputNode(node)) {
    return emitTsrxNode(source, node, h, false)
  }
  const replacements: Array<Replacement> = []
  collectTopLevelTsrxReplacements(source, node, h, replacements)
  return applyReplacements(source, node.start, node.end, replacements)
}

function collectTopLevelTsrxReplacements(source: string, node: unknown, h: string, out: Array<Replacement>): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectTopLevelTsrxReplacements(source, item, h, out)
    }
    return
  }
  if (!isPositionedNode(node)) return

  if (isArrowFunctionExpression(node) && isJSXCodeBlock(node.body)) {
    out.push({
      start: node.body.start,
      end: node.body.end,
      text: emitCodeBlockAsFunctionBody(source, node.body, h)
    })
    return
  }

  if (isTsrxOutputNode(node)) {
    out.push({
      start: node.start,
      end: node.end,
      text: emitTsrxNode(source, node, h, false)
    })
    return
  }

  for (const [key, value] of Object.entries(node)) {
    if (SKIP_KEYS.has(key)) continue
    collectTopLevelTsrxReplacements(source, value, h, out)
  }
}

function emitCodeBlockAsFunctionBody(source: string, node: JSXCodeBlockNode, h: string): string {
  const statements = node.body.map((stmt) => emitInRange(source, stmt, h))
  const renderExpr = node.render === null || node.render === undefined ? "null" : emitInRange(source, node.render, h)
  const lines = [...statements, `return ${renderExpr}`]
  return `{\n${lines.join("\n")}\n}`
}

function emitTsrxNode(source: string, node: PositionedNode, h: string, implicitKey: string | false): string {
  if (isJSXElement(node)) return emitJSXElement(source, node, h, implicitKey)
  if (isJSXFragment(node)) return emitJSXFragment(source, node, h)
  if (isJSXCodeBlock(node)) return `(() => ${emitCodeBlockAsFunctionBody(source, node, h)})()`
  if (isJSXIfExpression(node)) return emitJSXIf(source, node, h)
  if (isJSXForExpression(node)) return emitJSXFor(source, node, h)
  return emitInRange(source, node, h)
}

function emitAttributeValue(source: string, attr: JSXAttributeNode, h: string): string | null {
  if (attr.value === null) return null
  if (isLiteral(attr.value)) {
    return typeof attr.value.value === "string" ? JSON.stringify(attr.value.value) : String(attr.value.value)
  }
  if (isJSXExpressionContainer(attr.value)) {
    return emitInRange(source, attr.value.expression, h)
  }
  return null
}

function emitChildrenList(source: string, children: ReadonlyArray<PositionedNode>, h: string): ReadonlyArray<string> {
  const emitted: Array<string> = []
  for (const child of children) {
    if (isJSXText(child)) {
      const text = normalizeJsxText(child.value)
      if (text !== null) emitted.push(JSON.stringify(text))
      continue
    }
    if (isJSXExpressionContainer(child)) {
      if (child.expression.type === "JSXEmptyExpression") continue
      emitted.push(emitInRange(source, child.expression, h))
      continue
    }
    emitted.push(emitTsrxNode(source, child, h, false))
  }
  return emitted
}

function emitJSXFragment(source: string, node: JSXFragmentNode, h: string): string {
  const children = emitChildrenList(source, node.children, h)
  return `[${children.join(", ")}]`
}

function emitComponentElement(source: string, node: JSXElementNode, h: string): string {
  const tagName = formatTagName(node.openingElement.name)
  const propsEntries: Array<string> = []
  for (const attr of node.openingElement.attributes) {
    if (!isJSXAttribute(attr)) {
      propsEntries.push(`...${emitInRange(source, attr.argument, h)}`)
      continue
    }
    const attrName = isJSXIdentifier(attr.name) ? attr.name.name : `${attr.name.namespace.name}:${attr.name.name.name}`
    const valueExpr = emitAttributeValue(source, attr, h)
    propsEntries.push(`${formatObjectKey(attrName)}: ${valueExpr ?? "true"}`)
  }
  const children = emitChildrenList(source, node.children, h)
  if (children.length === 1 && children[0] !== undefined) {
    propsEntries.push(`children: ${children[0]}`)
  } else if (children.length > 1) {
    propsEntries.push(`children: [${children.join(", ")}]`)
  }
  if (propsEntries.length === 0) {
    return `${tagName}(${h})`
  }
  return `${tagName}(${h}, { ${propsEntries.join(", ")} })`
}

function emitJSXElement(source: string, node: JSXElementNode, h: string, implicitKey: string | false): string {
  if (isComponentTagName(node.openingElement.name)) {
    return emitComponentElement(source, node, h)
  }

  const tagName = formatTagName(node.openingElement.name)
  let expr = `${h}.${tagName}`
  let hasExplicitKey = false

  for (const attr of node.openingElement.attributes) {
    if (!isJSXAttribute(attr)) {
      throw new Error(`Spread attributes are not supported on intrinsic @effect/ui HTML elements (<${tagName}>)`)
    }

    if (isJSXNamespacedName(attr.name)) {
      const ns = attr.name.namespace.name
      const local = attr.name.name.name
      const valueExpr = emitAttributeValue(source, attr, h)
      if (ns === "on") {
        if (valueExpr === null) {
          throw new Error(`Event attribute on:${local} on <${tagName}> requires a handler expression`)
        }
        expr += `.on(${JSON.stringify(local)}, ${valueExpr})`
        continue
      }
      expr += `.attr(${JSON.stringify(`${ns}:${local}`)}, ${valueExpr ?? '""'})`
      continue
    }

    const name = attr.name.name
    const valueExpr = emitAttributeValue(source, attr, h)

    if (name === "key") {
      if (valueExpr === null) {
        throw new Error(`key attribute on <${tagName}> requires a string value`)
      }
      hasExplicitKey = true
      expr += `.key(${valueExpr})`
      continue
    }

    if (name === "class" || name === "className") {
      if (valueExpr !== null) {
        expr += `.class(${valueExpr})`
      }
      continue
    }

    if (name === "id") {
      if (valueExpr !== null) {
        expr += `.id(${valueExpr})`
      }
      continue
    }

    if (name === "disabled") {
      expr += `.disabled(${valueExpr ?? "true"})`
      continue
    }

    if (/^on[A-Z]/.test(name)) {
      if (valueExpr === null) {
        throw new Error(`Event attribute ${name} on <${tagName}> requires a handler expression`)
      }
      const eventName = name.slice(2).toLowerCase()
      expr += `.on(${JSON.stringify(eventName)}, ${valueExpr})`
      continue
    }

    expr += `.attr(${JSON.stringify(name)}, ${valueExpr ?? '""'})`
  }

  if (implicitKey !== false && !hasExplicitKey) {
    expr += `.key(${implicitKey})`
  }

  const children = emitChildrenList(source, node.children, h)
  if (children.length > 0) {
    expr += `.children(${children.join(", ")})`
  }

  return expr
}

function emitBlockAsExpr(source: string, block: BlockStatementNode, h: string, implicitKey: string | false): string {
  const items = block.body
  if (items.length === 0) return "null"

  const first = items[0]
  if (items.length === 1 && first !== undefined) {
    if (isTsrxOutputNode(first)) {
      return emitTsrxNode(source, first, h, implicitKey)
    }
    if (isExpressionStatement(first)) {
      return emitInRange(source, first.expression, h)
    }
    if (isBlockStatement(first)) {
      return emitBlockAsExpr(source, first, h, implicitKey)
    }
  }

  // Check if all statements are render outputs / expression statements (no declarations)
  const allOutputs = items.every(
    (stmt) => isTsrxOutputNode(stmt) || isExpressionStatement(stmt) || isBlockStatement(stmt)
  )
  if (allOutputs) {
    const parts = items.map((stmt) => {
      if (isTsrxOutputNode(stmt)) return emitTsrxNode(source, stmt, h, false)
      if (isExpressionStatement(stmt)) return emitInRange(source, stmt.expression, h)
      if (isBlockStatement(stmt)) return emitBlockAsExpr(source, stmt, h, false)
      return emitInRange(source, stmt, h)
    })
    return `[${parts.join(", ")}]`
  }

  // Setup statements followed by trailing render output(s)
  const setup: Array<string> = []
  const outputs: Array<string> = []
  for (const stmt of items) {
    if (isTsrxOutputNode(stmt)) {
      outputs.push(emitTsrxNode(source, stmt, h, outputs.length === 0 ? implicitKey : false))
    } else {
      setup.push(emitInRange(source, stmt, h))
    }
  }
  const returnExpr =
    outputs.length === 0 ? "null" : outputs.length === 1 ? (outputs[0] ?? "null") : `[${outputs.join(", ")}]`
  return `(() => {\n${[...setup, `return ${returnExpr}`].join("\n")}\n})()`
}

function emitJSXIf(source: string, node: JSXIfExpressionNode | IfStatementNode, h: string): string {
  const testExpr = emitInRange(source, node.test, h)
  const consequentExpr = emitBlockAsExpr(source, node.consequent, h, false)
  let alternateExpr = "null"
  if (node.alternate !== null && node.alternate !== undefined) {
    if (isJSXIfExpression(node.alternate) || isIfStatement(node.alternate)) {
      alternateExpr = emitJSXIf(source, node.alternate, h)
    } else if (isBlockStatement(node.alternate)) {
      alternateExpr = emitBlockAsExpr(source, node.alternate, h, false)
    }
  }
  return `(${testExpr} ? ${consequentExpr} : ${alternateExpr})`
}

const extractForLoopParam = (source: string, left: VariableDeclarationNode | PositionedNode): string => {
  if (isVariableDeclaration(left)) {
    const first = left.declarations[0]
    if (first !== undefined) {
      return source.slice(first.id.start, first.id.end)
    }
  }
  return source.slice(left.start, left.end)
}

function emitJSXFor(source: string, node: JSXForExpressionNode, h: string): string {
  const itemParam = extractForLoopParam(source, node.left)
  const params =
    node.index === null || node.index === undefined ? `(${itemParam})` : `(${itemParam}, ${node.index.name})`
  const iterableExpr = emitInRange(source, node.right, h)
  const implicitKey = node.key === null || node.key === undefined ? false : emitInRange(source, node.key, h)
  const bodyExpr = emitBlockAsExpr(source, node.body, h, implicitKey)

  if (node.empty === null || node.empty === undefined) {
    return `Array.from(${iterableExpr}, ${params} => ${bodyExpr})`
  }

  const emptyExpr = emitBlockAsExpr(source, node.empty, h, false)
  return `(() => {\nconst tsrxItems = Array.from(${iterableExpr})\nreturn tsrxItems.length === 0 ? ${emptyExpr} : tsrxItems.map(${params} => ${bodyExpr})\n})()`
}

/**
 * Compiles a `.tsrx` source module (parsed and validated with `@tsrx/core`) directly into
 * strictly-typed TypeScript targeting `@effect/ui`'s `h.*` builder API with zero runtime wrapper.
 */
export const compileTsrxToEffectUi = (
  source: string,
  filename: string,
  options: CompileOptions = {}
): CompileResult => {
  const helperName = options.helperName ?? "h"
  const ast = parseModule(source, filename)
  const analysis = analyzeTsrx(ast, filename, { collect: true })
  if (analysis.errors.length > 0) {
    const details = analysis.errors
      .map((err) => {
        if (typeof err === "string") return err
        if (typeof err.message === "string") return err.message
        return JSON.stringify(err)
      })
      .join("\n")
    throw new Error(`TSRX analysis failed for ${filename}:\n${details}`)
  }

  const replacements: Array<Replacement> = []
  collectTopLevelTsrxReplacements(source, ast, helperName, replacements)
  const code = applyReplacements(source, 0, source.length, replacements)
  return { code, filename }
}
