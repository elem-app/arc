import type { ElementId, Node } from "../types/ir.js";
import {
  isArcRef,
  isArcTraversal,
  toArcRef,
  toArcRefParts,
  toNodeRef,
  toNodeRefParts,
  type ArcRef,
  type ArcTraversalSet,
  type NodeRef,
  type Traversal,
} from "../types/runtime.js";
import type {
  BoundDeclaration,
  ReferenceBindings,
} from "./reference-bindings.js";
import type { RegistryEntry } from "./state.js";

// Lookup helpers receive the registry, so they use its identity to find the cache here.
// Runtime.init() installs one cache per registry. The weak key lets it be collected with the registry.
const resolvedNodes = new WeakMap<
  ReadonlyMap<ArcRef, RegistryEntry>,
  Map<RegistryEntry, Map<ArcRef | NodeRef, Node>>
>();

export function cacheInitializedNodes(
  entries: ReadonlyMap<ArcRef, RegistryEntry>,
) {
  resolvedNodes.set(
    entries,
    new Map(Array.from(entries.values(), (entry) => [entry, new Map()])),
  );
}

export function rootRefOf(ref: ArcRef | NodeRef): ArcRef {
  if (isArcRef(ref)) return ref;
  const { source, path } = toNodeRefParts(ref);
  return toArcRef(source, path[0] ?? "");
}

export function arcToNodeRef(ref: ArcRef): NodeRef {
  const { source, identifier } = toArcRefParts(ref);
  return toNodeRef(source, [identifier]);
}

export function traversalToNodeRef(traversal: Traversal): NodeRef {
  return isArcTraversal(traversal)
    ? arcToNodeRef(traversal.ref)
    : traversal.ref;
}

export function toAnonymousCopyRef(
  ownerTraversal: Traversal,
  identifier: string,
  stmtId: ElementId,
): NodeRef {
  const owner = toNodeRefParts(traversalToNodeRef(ownerTraversal));
  return toNodeRef(owner.source, [
    ...owner.path,
    anonymousCopySegment(identifier, stmtId),
  ]);
}

/** The decoded address segment identifying one anonymous copy statement. */
export function anonymousCopySegment(
  identifier: string,
  stmtId: ElementId,
): string {
  return `${identifier}#${stmtId}`;
}

export function getEntryForRef(
  entries: ReadonlyMap<ArcRef, RegistryEntry>,
  ref: ArcRef | NodeRef,
): RegistryEntry | undefined {
  return entries.get(rootRefOf(ref));
}

export function formatRef(ref: ArcRef | NodeRef): string {
  if (isArcRef(ref)) {
    const { source, identifier } = toArcRefParts(ref);
    return `${source}::${identifier}`;
  }
  const { source, path } = toNodeRefParts(ref);
  return `${source}::${path.join(".")}`;
}

export function indexTraversals(
  traversals: ArcTraversalSet,
): Map<ArcRef, Extract<Traversal, { ref: ArcRef }>> {
  const indexed = new Map<ArcRef, Extract<Traversal, { ref: ArcRef }>>();
  for (const traversal of traversals) indexed.set(traversal.ref, traversal);
  return indexed;
}

export function getNodeForRef(
  entries: ReadonlyMap<ArcRef, RegistryEntry>,
  entry: RegistryEntry,
  ref: ArcRef | NodeRef,
  bindings: ReferenceBindings,
): Node | undefined {
  const cache = resolvedNodes.get(entries)?.get(entry);
  const cached = cache?.get(ref);
  if (cached) return cached;
  const node = decodeOccurrence(entries, ref, bindings)?.at(-1)?.declaration
    .node;
  if (node) cache?.set(ref, node);
  return node;
}

/** Decode addresses structurally; copy sites point directly to registered declarations. */
function decodeOccurrence(
  entries: ReadonlyMap<ArcRef, RegistryEntry>,
  ref: ArcRef | NodeRef,
  bindings: ReferenceBindings,
): { declaration: BoundDeclaration; length: number }[] | undefined {
  const parts = toNodeRefParts(isArcRef(ref) ? arcToNodeRef(ref) : ref);
  const root = entries.get(toArcRef(parts.source, parts.path[0] ?? ""))?.root;
  if (!root) return undefined;
  let declaration = bindings.declarations.get(root);
  if (!declaration) throw new Error(`Unbound declaration: ${root.identifier}`);
  const prefixes = [{ declaration, length: 1 }];
  for (let index = 1; index < parts.path.length; index++) {
    const segment = parts.path[index]!;
    const child: Node | undefined = declaration.node.children.find(
      (node) => node.identifier === segment,
    );
    declaration = child
      ? bindings.declarations.get(child)
      : bindings.copyTargets.get(declaration.node)?.get(segment);
    if (!declaration) return undefined;
    prefixes.push({ declaration, length: index + 1 });
  }
  return prefixes;
}

/** Select a bound declaration's named occurrence relative to the executing owner. */
export function resolveOccurrenceRef(
  target: BoundDeclaration,
  ownerRef: NodeRef,
  entries: ReadonlyMap<ArcRef, RegistryEntry>,
  bindings: ReferenceBindings,
): ArcRef | NodeRef | undefined {
  if (target.kind === "arc") return target.ref;
  const chain: BoundDeclaration[] = [target];
  const ancestors = new Map<BoundDeclaration, number>();
  let root: BoundDeclaration = target;
  while (root.kind === "node") {
    root = root.parent;
    ancestors.set(root, chain.length);
    chain.push(root);
  }
  const prefixes = decodeOccurrence(entries, ownerRef, bindings);
  if (!prefixes) return undefined;
  const parts = toNodeRefParts(ownerRef);
  for (let index = prefixes.length - 1; index >= 0; index--) {
    const prefix = prefixes[index]!;
    const ancestorIndex = ancestors.get(prefix.declaration);
    if (ancestorIndex === undefined) continue;
    const suffix = chain
      .slice(0, ancestorIndex)
      .reverse()
      .map((declaration) => declaration.node.identifier);
    return toNodeRef(parts.source, [
      ...parts.path.slice(0, prefix.length),
      ...suffix,
    ]);
  }
  const { source } = toArcRefParts(root.ref);
  return toNodeRef(
    source,
    chain.reverse().map((declaration) => declaration.node.identifier),
  );
}

export function lexicalParentRef(ref: NodeRef): NodeRef | undefined {
  const { source, path } = toNodeRefParts(ref);
  if (path.length <= 1) return undefined;
  return toNodeRef(source, path.slice(0, -1));
}

export function findTraversal(
  root: Traversal,
  ref: NodeRef,
): Traversal | undefined {
  if (!isArcTraversal(root) && root.ref === ref) return root;
  if (isArcTraversal(root) && arcToNodeRef(root.ref) === ref) return root;
  for (const child of root.ownedChildren) {
    const found = findTraversal(child, ref);
    if (found) return found;
  }
  for (const child of root.ephemeralChildren) {
    const found = findTraversal(child, ref);
    if (found) return found;
  }
  return undefined;
}

export function findTraversalInSet(
  traversals: ArcTraversalSet,
  ref: NodeRef,
): Traversal | undefined {
  for (const traversal of traversals) {
    const found = findTraversal(traversal, ref);
    if (found) return found;
  }
  return undefined;
}
