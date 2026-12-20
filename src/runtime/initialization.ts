import {
  isObservableCell,
  observingQuestions,
  type CatchDeflectionStatement,
  type Cell,
  type CellTarget,
  type Document,
  type EffectStatement,
  type HostCallArgument,
  type Node,
  type NodeReadSet,
  type SemanticString,
  type Statement,
  type ValueExpression,
} from "../types/ir.js";
import type { ArcRef, RuntimeRegistryIssue } from "../types/runtime.js";
import {
  resolveImportRefs,
  resolveMapBindingContext,
  validateImportedEnterBindings,
  type MapBindingContext,
} from "./channel-registration.js";
import type {
  BoundDeclaration,
  ReferenceBindings,
  ReferenceSite,
} from "./reference-bindings.js";
import { anonymousCopySegment } from "./refs.js";
import type { RegistryEntry } from "./state.js";

/** Prepare the registry in one scoped syntax walk, retaining all independent diagnostics. */
export function initializeRegistry(
  collectedEntries: ReadonlyMap<ArcRef, RegistryEntry>,
): {
  entries: Map<ArcRef, RegistryEntry>;
  referenceBindings: ReferenceBindings;
  issues: RuntimeRegistryIssue[];
} {
  const { entries, issues } = resolveImportRefs(collectedEntries);
  const declarations = new Map<Node, BoundDeclaration>();
  const roots = new Map<Document, Map<string, BoundDeclaration>>();
  const references = new Map<ReferenceSite, BoundDeclaration>();
  const readSets = new Map<
    NodeReadSet,
    ReadonlyMap<string, BoundDeclaration>
  >();
  const copyTargets = new Map<Node, Map<string, BoundDeclaration>>();
  for (const entry of entries.values()) {
    const declaration: BoundDeclaration = {
      kind: "arc",
      node: entry.root,
      ref: entry.arc,
    };
    declarations.set(entry.root, declaration);
    let localRoots = roots.get(entry.document);
    if (!localRoots) roots.set(entry.document, (localRoots = new Map()));
    localRoots.set(entry.root.identifier, declaration);
  }
  for (const entry of entries.values()) {
    const localRoots = roots.get(entry.document)!;
    const locals = new Map<string, BoundDeclaration[]>();
    const imports = new Map<string, number>();
    const cells: Cell[] = [];
    const lookup = (
      identifier: string,
    ): { target: BoundDeclaration | undefined; imported: boolean } => {
      const local =
        locals.get(identifier)?.at(-1) ?? localRoots.get(identifier);
      if (local) return { target: local, imported: false };
      if (!imports.has(identifier))
        throw new Error(`Unbound node reference: ${identifier}`);
      const importedRef = entry.importRefs[identifier];
      // Import resolution already reported this failure; continue independent work.
      if (!importedRef) return { target: undefined, imported: true };
      const importedNode = entries.get(importedRef)?.root;
      const target = importedNode && declarations.get(importedNode);
      if (!target)
        throw new Error(`Resolved import has no declaration: ${identifier}`);
      return { target, imported: true };
    };
    const visitNode = (node: Node): void => {
      const parent = declarations.get(node)!;
      const cellDepth = cells.length;
      cells.push(...node.cells);
      // Predeclare siblings before their bodies so source order has no effect.
      for (const child of node.children) {
        const declaration: BoundDeclaration = {
          kind: "node",
          node: child,
          parent,
        };
        declarations.set(child, declaration);
        let stack = locals.get(child.identifier);
        if (!stack) locals.set(child.identifier, (stack = []));
        stack.push(declaration);
      }
      for (const name of node.imports)
        imports.set(name, (imports.get(name) ?? 0) + 1);
      const bindReference = (
        site: ReferenceSite,
      ): BoundDeclaration | undefined => {
        const { target, imported } = lookup(site.identifier);
        if (!target) return undefined;
        if ("kind" in site && site.kind === "arcRef" && target.kind !== "arc")
          throw new Error(`Arc reference requires a root: ${site.identifier}`);
        if ("imported" in site && site.imported !== imported)
          throw new Error(`Inconsistent target binding: ${site.identifier}`);
        references.set(site, target);
        return target;
      };
      const context: WalkContext = {
        node,
        entry,
        cells,
        bindReference,
        copyTargets,
        issues,
      };
      for (const plan of entry.rewalkPlan?.bySeg.get(node)?.values() ?? []) {
        if (plan.nodeIdentifiers.length === 0) continue;
        const bound = new Map<string, BoundDeclaration>();
        for (const identifier of plan.nodeIdentifiers) {
          const target = lookup(identifier).target;
          if (target) bound.set(identifier, target);
        }
        readSets.set(plan, bound);
      }
      if (node.guidance) walkExpression(node.guidance, context);
      for (const cell of node.cells) {
        if (isObservableCell(cell)) {
          for (const question of observingQuestions(cell))
            walkExpression(question, context);
        }
        if (cell.type === "artifact" && cell.initializer)
          walkExpression(cell.initializer, context);
      }
      for (const statements of [
        node.statements,
        node.trigger,
        node.guard,
        node.effects,
        node.deflectWhen,
        node.catchDeflection,
        node.catchInterruption,
      ]) {
        walkStatements(statements ?? [], context);
      }
      for (const child of node.children) visitNode(child);
      for (const child of node.children) {
        const stack = locals.get(child.identifier)!;
        stack.pop();
        if (stack.length === 0) locals.delete(child.identifier);
      }
      cells.length = cellDepth;
      for (const name of node.imports) {
        const count = imports.get(name)! - 1;
        if (count === 0) imports.delete(name);
        else imports.set(name, count);
      }
    };
    visitNode(entry.root);
  }
  return {
    entries,
    referenceBindings: { declarations, references, readSets, copyTargets },
    issues,
  };
}

type WalkContext = {
  node: Node;
  entry: RegistryEntry;
  cells: readonly Cell[];
  map?: MapBindingContext;
  bindReference: (site: ReferenceSite) => BoundDeclaration | undefined;
  copyTargets: Map<Node, Map<string, BoundDeclaration>>;
  issues: RuntimeRegistryIssue[];
};

function initializeEntry(
  statement: Extract<Statement, { kind: "enter-node" | "enter-loop" }>,
  context: WalkContext,
): void {
  const target = context.bindReference(statement.target);
  if (!target) return;
  if (target.node === context.node && !statement.target.imported)
    throw new Error(
      `Entry targets its enclosing declaration: ${statement.target.identifier}`,
    );
  validateImportedEnterBindings(
    statement,
    target.node.signature,
    context.node,
    context.cells,
    context.map,
    context.entry,
    context.issues,
  );
  if (statement.target.mode === "newcopy")
    indexCopySite(statement, target, context);
}

function indexCopySite(
  statement: Extract<Statement, { kind: "enter-node" | "enter-loop" }>,
  target: BoundDeclaration,
  context: WalkContext,
): void {
  let sites = context.copyTargets.get(context.node);
  if (!sites) context.copyTargets.set(context.node, (sites = new Map()));
  const segment = anonymousCopySegment(
    statement.target.identifier,
    statement.id,
  );
  if (sites.has(segment)) throw new Error(`Duplicate copy site: ${segment}`);
  sites.set(segment, target);
}

type ExecutableStatement =
  | Statement
  | CatchDeflectionStatement
  | EffectStatement;

function walkTarget(target: CellTarget, context: WalkContext): void {
  const [, ...accessors] = target;
  for (const accessor of accessors) walkExpression(accessor, context);
}

function walkStatements(
  statements: readonly ExecutableStatement[],
  context: WalkContext,
): void {
  for (const statement of statements) {
    switch (statement.kind) {
      case "if":
        walkExpression(statement.test, context);
        walkStatements(statement.consequent, context);
        walkStatements(statement.alternate ?? [], context);
        break;
      case "batch":
        walkStatements(statement.members, context);
        break;
      case "label":
      case "invoke":
        walkStatements(statement.body, context);
        break;
      case "map":
        walkExpression(statement.receiver, context);
        if (statement.results && typeof statement.results !== "string")
          walkExpression(statement.results, context);
        walkStatements(statement.body, {
          ...context,
          map: resolveMapBindingContext(
            statement,
            context.cells,
            context.node.signature,
          ),
        });
        break;
      case "set":
        walkTarget(statement.target, context);
        walkExpression(statement.value, context);
        break;
      case "set-return":
      case "set-span":
        walkExpression(statement.value, context);
        break;
      case "return":
        if (statement.value) walkExpression(statement.value, context);
        break;
      case "observe":
      case "observeOrAsk":
        if (statement.question) walkExpression(statement.question, context);
        walkTarget(statement.target, context);
        break;
      case "observeGroup":
      case "observeOrAskGroup":
        for (const target of statement.targets) walkTarget(target, context);
        break;
      case "unset":
        walkTarget(statement.target, context);
        break;
      case "instruction":
        walkExpression(statement.template, context);
        walkStatements(statement.resolveWhen ?? [], context);
        walkStatements(statement.deflectWhen ?? [], context);
        break;
      case "enter-loop":
        initializeEntry(statement, context);
        walkStatements(statement.resolveWhen, context);
        break;
      case "host-call":
        walkExpression(statement, context);
        break;
      case "enter-node":
        initializeEntry(statement, context);
        break;
      case "break":
        break;
      default: {
        const exhaustive: never = statement;
        throw new Error(`Unhandled statement: ${exhaustive}`);
      }
    }
  }
}

function walkArgument(argument: HostCallArgument, context: WalkContext): void {
  switch (argument.kind) {
    case "value":
    case "semantic":
      walkExpression(argument.value, context);
      break;
    case "array":
      argument.elements.forEach((element) => walkArgument(element, context));
      break;
    case "object":
      Object.values(argument.value).forEach((value) =>
        walkArgument(value, context),
      );
      break;
  }
}

function walkExpression(
  expression: ValueExpression | SemanticString,
  context: WalkContext,
): void {
  switch (expression.kind) {
    case "arcRef":
    case "nodeState":
      context.bindReference(expression);
      break;
    case "template-string":
      for (const part of expression.parts) {
        if (part.kind === "expression")
          walkExpression(part.expression, context);
      }
      break;
    case "host-call":
      expression.arguments.forEach((argument) =>
        walkArgument(argument, context),
      );
      break;
    case "judge":
      walkExpression(expression.question, context);
      break;
    case "comparison":
    case "arithmetic":
    case "logical":
      walkExpression(expression.left, context);
      walkExpression(expression.right, context);
      break;
    case "conditional":
      walkExpression(expression.test, context);
      walkExpression(expression.consequent, context);
      walkExpression(expression.alternate, context);
      break;
    case "numericUnary":
    case "numIsFinite":
    case "unary":
      walkExpression(expression.argument, context);
      break;
    case "regexTest":
      walkExpression(expression.target, context);
      break;
    case "arrayElementRead":
      walkExpression(expression.array, context);
      walkExpression(expression.index, context);
      break;
    case "arrayLength":
      walkExpression(expression.array, context);
      break;
    case "field":
    case "satisfies":
      walkExpression(expression.receiver, context);
      break;
    case "arrayLiteral":
      expression.elements.forEach((element) =>
        walkExpression(element, context),
      );
      break;
    case "structLiteral":
      Object.values(expression.fields).forEach((value) =>
        walkExpression(value, context),
      );
      break;
    case "artifact":
      walkExpression(expression.path, context);
      break;
    case "fmt":
      walkExpression(expression.value, context);
      break;
    case "dialogTurnsSince":
      walkExpression(expression.receiver, context);
      walkExpression(expression.baseline, context);
      break;
    case "deflectionEscaped":
      context.bindReference(expression.target);
      break;
    case "literal":
    case "cell":
    case "channel":
    case "isUnset":
    case "channelIsUnset":
    case "span":
    case "dialogCursor":
    case "scope":
    case "enterCount":
    case "interruptionId":
    case "interruptionReason":
    case "pendingState":
      break;
    default: {
      const exhaustive: never = expression;
      throw new Error(`Unhandled expression: ${exhaustive}`);
    }
  }
}
