import type {
  ArcReferenceExpression,
  EnterTarget,
  Node,
  NodeReadSet,
  NodeStateExpression,
  SegKey,
} from "../types/ir.js";
import type { ArcRef } from "../types/runtime.js";
import type { RegistryEntry } from "./state.js";

/** A registered declaration, independent of its traversal occurrences. */
export type BoundDeclaration =
  | { kind: "arc"; node: Node; ref: ArcRef }
  | { kind: "node"; node: Node; parent: BoundDeclaration };

/** An authored root/state expression or entry/deflection target. */
export type ReferenceSite =
  | ArcReferenceExpression
  | NodeStateExpression
  | EnterTarget;

/** Runtime-owned indexes keyed by private registered syntax objects. */
export type ReferenceBindings = {
  declarations: ReadonlyMap<Node, BoundDeclaration>;
  references: ReadonlyMap<ReferenceSite, BoundDeclaration>;
  readSets: ReadonlyMap<NodeReadSet, ReadonlyMap<string, BoundDeclaration>>;
  copyTargets: ReadonlyMap<Node, ReadonlyMap<string, BoundDeclaration>>;
};

/** Missing bindings after successful initialization are internal invariants. */
export function boundReference(
  bindings: ReferenceBindings,
  site: ReferenceSite,
): BoundDeclaration {
  const target = bindings.references.get(site);
  if (!target) throw new Error(`Unbound reference: ${site.identifier}`);
  return target;
}

/** Resolve a read-set identifier using the plan's initialized declaring scope. */
export function boundReadSetReference(
  bindings: ReferenceBindings,
  plan: NodeReadSet,
  identifier: string,
): BoundDeclaration {
  const target = bindings.readSets.get(plan)?.get(identifier);
  if (!target) throw new Error(`Unbound read-set reference: ${identifier}`);
  return target;
}

/** Read-set plans belong to the registered definition, including in foreign copies. */
export function declarationReadSet(
  entries: ReadonlyMap<ArcRef, RegistryEntry>,
  bindings: ReferenceBindings,
  node: Node,
  seg: SegKey,
): NodeReadSet | undefined {
  let declaration = bindings.declarations.get(node);
  if (!declaration) throw new Error(`Unbound declaration: ${node.identifier}`);
  while (declaration.kind === "node") declaration = declaration.parent;
  return entries.get(declaration.ref)?.rewalkPlan?.bySeg.get(node)?.get(seg);
}
