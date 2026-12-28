import { analyzeDocument, stampElementIds } from "../parser/index.js";
import {
  acceptsHostArgumentCount,
  resolveHostOperation,
} from "../spec/host-operations.js";
import { admitValue, resolveReferenceSpec } from "../spec/resolution.js";
import type {
  ActionBrief,
  ActionReport,
  ProjectDialog,
  TerminalBrief,
  TriggerBrief,
  TriggerReport,
} from "../types/host-interaction.js";
import type {
  ActionStatement,
  ArrayReference,
  Cell,
  Document,
  EffectStatement,
  ElementId,
  HostCall,
  MapAction,
  Node,
  NodeReadSet,
  Statement,
  ValidationIssue,
} from "../types/ir.js";
import { getChannelSpec, mapResultsLabel } from "../types/ir.js";
import {
  isArcRef,
  toArcRef,
  type ActionState,
  type ArcRef,
  type ArcTraversal,
  type ArcTraversalSet,
  type NodeRef,
  type PinEntry,
  type RuntimeDocumentIssue,
  type RuntimeRegistrationIssue,
  type RuntimeRegistryIssue,
  type StateSnapshot,
  type Traversal,
} from "../types/runtime.js";
import type { CellSpec, ChannelSpec, HostModuleSpec } from "../types/spec.js";
import {
  cloneWithCanonicalNumbers,
  createArtifactValue,
  firstInvalidPayloadValue,
  firstNonFiniteNumberPath,
  isArtifactValue,
  isRenderedSemanticText,
  pathOfArtifactValue,
  type CellValue,
} from "../types/value.js";
import {
  acceptActionReport,
  acceptDeflectionReport,
  buildActionBrief,
  buildPoisonedActionBrief,
  buildRetryTriggerBrief,
  buildTriggerBrief,
  validateActionReport,
  validateTriggerReport,
  type BuiltActionOutput,
} from "./briefs.js";
import { assertAssignableChannelValue } from "./channel-values.js";
import {
  admitBoundHostArgument,
  cloneHostModuleRegistry,
} from "./host-modules.js";
import { initializeRegistry } from "./initialization.js";
import {
  canonicalizeNegativeZeroInPlace,
  clonePreservingNumbers,
} from "./payload.js";
import {
  boundReadSetReference,
  boundReference,
  declarationReadSet,
  type ReferenceBindings,
} from "./reference-bindings.js";
import {
  arcToNodeRef,
  cacheInitializedNodes,
  formatRef,
  getEntryForRef,
  getNodeForRef,
  lexicalParentRef,
  resolveOccurrenceRef,
  traversalToNodeRef,
} from "./refs.js";
import { admitHostCallResults } from "./report-validation.js";
import {
  cloneCellValue,
  cloneTraversalSet,
  createEmptyArcTraversal,
  restartTraversal,
  selectActionRootTraversal,
  type ActionBriefState,
  type RegistryEntry,
  type TriggerBriefState,
} from "./state.js";

export {
  isArcRef,
  toArcRef,
  toArcRefParts,
  toNodeRef,
  toNodeRefParts,
} from "../types/runtime.js";
export { validateActionReport, validateTriggerReport } from "./briefs.js";
export { findActiveRoot } from "./state.js";

export type RuntimeOptions = {
  hostModules?: ReadonlyMap<string, HostModuleSpec>;
};

/** Comprehensive expected validation failure from `Runtime.add()` or `init()`. */
export class RuntimeRegistrationError extends Error {
  readonly operation: "add" | "init";
  readonly issues: readonly RuntimeRegistrationIssue[];

  constructor(
    operation: "add" | "init",
    issues: readonly RuntimeRegistrationIssue[],
  ) {
    super(
      `Runtime.${operation}() failed with ${issues.length} registration issue${issues.length === 1 ? "" : "s"}:\n${issues
        .map((issue) => `${issue.code}: ${issue.message}`)
        .join("\n")}`,
    );
    this.name = "RuntimeRegistrationError";
    this.operation = operation;
    this.issues = issues;
  }
}

function documentRegistrationIssues(
  source: string,
  issues: readonly ValidationIssue[],
): RuntimeDocumentIssue[] {
  return issues.map((issue) => ({
    phase: "document",
    source,
    code: issue.code,
    message: issue.message,
    loc: issue.loc,
  }));
}

function compareRegistryIssues(
  left: RuntimeRegistryIssue,
  right: RuntimeRegistryIssue,
): number {
  const leftKey = registryIssueSortKey(left);
  const rightKey = registryIssueSortKey(right);
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

function registryIssueSortKey(issue: RuntimeRegistryIssue): string {
  const location = issue.loc
    ? `${String(issue.loc.start.line).padStart(10, "0")}:${String(issue.loc.start.column).padStart(10, "0")}`
    : "";
  if (issue.code === "UNRESOLVED_IMPORT") {
    return [
      issue.source,
      location,
      issue.code,
      issue.localName,
      issue.importedSource,
      issue.importedName,
    ].join("\0");
  }
  return [
    issue.arc,
    issue.node,
    location,
    issue.actionId,
    issue.namespace,
    issue.key,
    issue.code,
  ].join("\0");
}

export class Runtime {
  readonly #hostModules: ReadonlyMap<string, HostModuleSpec>;
  readonly #sourcesRequiringPostBindingValidation = new Set<string>();
  readonly #documents = new Map<string, Document>();
  readonly #entries = new Map<ArcRef, RegistryEntry>();
  readonly #actionBriefState = new WeakMap<ActionBrief, ActionBriefState>();
  readonly #triggerBriefState = new WeakMap<TriggerBrief, TriggerBriefState>();
  /** Registry-wide derived bindings, installed only by successful initialization. */
  #referenceBindings!: ReferenceBindings;
  #initialized = false;

  constructor(options: RuntimeOptions = {}) {
    this.#hostModules = cloneHostModuleRegistry(options.hostModules);
  }

  add(source: string, document: Document): this {
    if (this.#initialized) {
      throw new Error(
        "Runtime is initialized and cannot collect more documents",
      );
    }
    if (this.#documents.has(source)) {
      throw new Error(`Document already registered for source ${source}`);
    }

    // Validate the caller's raw graph before cloning can erase malformed
    // payload descriptors, symbols, array holes, or other non-data shapes. A
    // caller may omit canonical element ids, which stamping below repairs.
    const rawAnalysis = analyzeDocument(document);
    const rawIssues = rawAnalysis.issues.filter(
      (issue) => issue.code !== "ELEMENT_ID",
    );
    if (rawIssues.length > 0) {
      throw new RuntimeRegistrationError(
        "add",
        documentRegistrationIssues(source, rawIssues),
      );
    }
    // Preserve JavaScript numeric values in the private runtime snapshot.
    const registeredDocument = clonePreservingNumbers(document);
    // Stamps the private clone (never the caller's document), so hand-built
    // IR registers without a manual normalization step. The analysis below
    // then verifies canonical ids as a no-op.
    for (const root of registeredDocument.roots) stampElementIds(root);
    const analysis = analyzeDocument(registeredDocument, {
      hostModules: this.#hostModules,
    });
    if (analysis.issues.length > 0) {
      throw new RuntimeRegistrationError(
        "add",
        documentRegistrationIssues(source, analysis.issues),
      );
    }
    canonicalizeNegativeZeroInPlace(registeredDocument);
    const rewalkPlan = analysis.rewalkPlan;

    const registrations: RegistryEntry[] = [];
    const pendingArcs = new Set<ArcRef>();
    for (const root of registeredDocument.roots) {
      const arc = toArcRef(source, root.identifier);
      if (this.#entries.has(arc) || pendingArcs.has(arc)) {
        throw new Error(`Duplicate arc registration: ${formatRef(arc)}`);
      }
      pendingArcs.add(arc);
      registrations.push({
        arc,
        document: registeredDocument,
        root,
        importRefs: {},
        hostModules: this.#hostModules,
        rewalkPlan,
      });
    }

    if (analysis.requiresPostBindingValidation)
      this.#sourcesRequiringPostBindingValidation.add(source);
    this.#documents.set(source, registeredDocument);
    for (const entry of registrations) {
      this.#entries.set(entry.arc, entry);
    }
    return this;
  }

  /** Resolves and validates the complete collected registry atomically. */
  init(): this {
    if (this.#initialized) return this;
    const initialization = initializeRegistry(this.#entries);
    const issues: RuntimeRegistrationIssue[] = initialization.issues.sort(
      compareRegistryIssues,
    );
    // Use the prospective bindings for diagnostics only. The original read sets
    // are the keys in the binding index built by initializeRegistry.
    for (const source of [
      ...this.#sourcesRequiringPostBindingValidation,
    ].sort()) {
      const analysis = analyzeDocument(this.#documents.get(source)!, {
        hostModules: this.#hostModules,
        resolveImportedArc: (site) =>
          initialization.referenceBindings.references.get(site)?.node,
      });
      analysis.issues.sort(
        (a, b) =>
          (a.loc?.start.line ?? 0) - (b.loc?.start.line ?? 0) ||
          (a.loc?.start.column ?? 0) - (b.loc?.start.column ?? 0),
      );
      issues.push(...documentRegistrationIssues(source, analysis.issues));
    }
    if (issues.length > 0) {
      throw new RuntimeRegistrationError("init", issues);
    }

    this.#referenceBindings = initialization.referenceBindings;
    this.#entries.clear();
    for (const [arc, entry] of initialization.entries) {
      this.#entries.set(arc, entry);
    }
    cacheInitializedNodes(this.#entries);
    this.#initialized = true;
    return this;
  }

  has(arc: ArcRef): boolean {
    return this.#entries.has(arc);
  }

  /** After initialization, inspect a detached definition at a root, child, or copy address. */
  nodeForRef(ref: ArcRef | NodeRef): Node | undefined {
    this.#assertInitialized();
    const entry = getEntryForRef(this.#entries, ref);
    const node =
      entry &&
      getNodeForRef(this.#entries, entry, ref, this.#referenceBindings);
    return node && cloneWithCanonicalNumbers(node);
  }

  newTraversalSet(): ArcTraversalSet {
    return [];
  }

  newTraversal(arc: ArcRef): ArcTraversal {
    this.#assertInitialized();
    const entry = this.#getEntry(arc);
    return createEmptyArcTraversal(arc, entry.root);
  }

  /** Probe the selected roots using a projector over the current probe history. */
  startTrigger(
    traversals: ArcTraversalSet,
    projectDialog: ProjectDialog,
    opts: { arcRefs?: readonly ArcRef[] } = {},
  ): TriggerBrief {
    this.#assertInitialized();
    assertPersistedTraversalValues(
      this.#entries,
      traversals,
      this.#referenceBindings,
    );
    const triggerEntries = this.#triggerEntries(opts.arcRefs);
    // No prior candidate state: every arc starts a fresh trigger consultation.
    return this.#storeTriggerBrief(
      projectDialog,
      buildTriggerBrief(
        this.#entries,
        this.#referenceBindings,
        triggerEntries,
        traversals,
        projectDialog,
      ),
      triggerEntries,
    );
  }

  /** Apply a trigger report and project the current history for each remaining candidate. */
  progressTrigger(brief: TriggerBrief, report: TriggerReport): TriggerBrief {
    this.#assertInitialized();
    const state = this.#triggerBriefState.get(brief);
    if (!state) throw new Error("Unknown trigger brief");
    const { projectDialog } = state;
    const validation = validateTriggerReport(state.snapshot, report);
    if (validation.rejected) {
      return this.#storeTriggerBrief(
        projectDialog,
        buildRetryTriggerBrief(
          state.entries,
          state.traversals,
          state.snapshot,
          validation.issues,
          state.priorReport,
          state.candidates,
        ),
        state.triggerEntries,
      );
    }
    const typed = admitHostCallResults(
      state.snapshot.hostCalls,
      validation.accepted.hostCalls ?? {},
      this.#hostModules,
      state.entries,
      new Set(state.snapshot.hostCalls.map((call) => call.id)),
    );
    if (typed.accepted) validation.accepted.hostCalls = typed.accepted;
    else delete validation.accepted.hostCalls;
    validation.issues.push(...typed.issues);
    return this.#storeTriggerBrief(
      projectDialog,
      buildTriggerBrief(
        state.entries,
        state.referenceBindings,
        state.triggerEntries,
        state.traversals,
        projectDialog,
        validation.accepted,
        state.priorReport,
        state.candidates,
        validation.issues,
      ),
      state.triggerEntries,
    );
  }

  /** Start or reconstruct action work, projecting dialog in each evaluated scope. */
  start(
    traversals: ArcTraversalSet,
    projectDialog: ProjectDialog,
  ): ActionBrief | TerminalBrief {
    this.#assertInitialized();
    assertPersistedTraversalValues(
      this.#entries,
      traversals,
      this.#referenceBindings,
    );
    traversals = cloneTraversalSet(traversals);
    const rootTraversal = selectActionRootTraversal(traversals);
    if (rootTraversal.state === "interrupted") rootTraversal.state = undefined;
    if (rootTraversal.phase !== "entered") {
      throw new Error(
        `Root traversal phase must be "entered", got "${rootTraversal.phase}"`,
      );
    }
    const entry = this.#getEntry(rootTraversal.ref);
    try {
      return this.#storeActionBrief(
        projectDialog,
        entry,
        buildActionBrief(
          this.#entries,
          this.#referenceBindings,
          entry,
          traversals,
          projectDialog,
        ),
      );
    } catch (error) {
      return this.#storeActionBrief(
        projectDialog,
        entry,
        buildPoisonedActionBrief(
          this.#entries,
          this.#referenceBindings,
          entry,
          traversals,
          projectDialog,
          rootTraversal.activeFrame?.activeRef ?? arcToNodeRef(entry.arc),
          error,
        ),
      );
    }
  }

  /** Start a fresh root with optional arguments and a scoped dialog projector. */
  enterArc(
    arc: ArcRef,
    projectDialog: ProjectDialog,
    options: { args?: Readonly<Record<string, CellValue>> } = {},
  ): ActionBrief | TerminalBrief {
    this.#assertInitialized();
    const entry = this.#getEntry(arc);
    const traversal = restartTraversal(entry);
    for (const [key, value] of Object.entries(options.args ?? {})) {
      const spec = getChannelSpec(entry.root.signature, "args", key);
      if (!spec) {
        throw new Error(
          `Unknown args channel key "${key}" for direct Arc entry: ${formatRef(arc)}`,
        );
      }
      assertAssignableChannelValue("args", key, spec, value, "arc-entry");
      traversal.enterChannels.args[key] = {
        kind: "value",
        value: cloneCellValue(cloneWithCanonicalNumbers(value)) ?? value,
      };
    }
    return this.start([traversal], projectDialog);
  }

  /** Apply a report to its issued brief and project the current history as execution resumes. */
  progress(
    brief: ActionBrief,
    report: ActionReport,
  ): ActionBrief | TerminalBrief {
    this.#assertInitialized();
    const state = this.#actionBriefState.get(brief);
    if (!state) throw new Error("Unknown action brief");
    const { projectDialog } = state;

    const rootTraversal = selectActionRootTraversal(
      state.traversals,
      state.entry.arc,
    );
    const validation = validateActionReport(state.snapshot, report);
    let rollback = state.traversals;
    try {
      let next = state.traversals;
      if (!validation.rejected && rootTraversal.phase === "entered") {
        const typed = admitHostCallResults(
          state.snapshot.hostCalls,
          validation.accepted.hostCalls ?? {},
          this.#hostModules,
          state.entries,
          state.hostCallValueDemands,
        );
        if (typed.accepted) validation.accepted.hostCalls = typed.accepted;
        else delete validation.accepted.hostCalls;
        validation.issues.push(...typed.issues);
        if (validation.accepted.move === "poison") {
          const poisonReason = validation.accepted.poisonReason;
          return this.#storeActionBrief(
            projectDialog,
            state.entry,
            buildPoisonedActionBrief(
              state.entries,
              state.referenceBindings,
              state.entry,
              state.traversals,
              projectDialog,
              state.snapshot.active,
              poisonReason?.reason ?? "Host poisoned the active Arc frontier.",
              poisonReason?.reasonCode ?? "host-poisoned",
            ),
          );
        }

        if (state.snapshot.transition) {
          // Acknowledgement clears the gate before planning the next frontier.
          next = cloneTraversalSet(state.traversals);
          selectActionRootTraversal(next, state.entry.arc).pendingTransition =
            undefined;
        } else if (validation.accepted.move === "deflect") {
          rollback = acceptDeflectionReport(state);
          next = rollback;
        } else {
          next = acceptActionReport(state, validation.accepted).traversals;
        }
      }
      // A rejected report also replans and can fail during projection.
      return this.#storeActionBrief(
        projectDialog,
        state.entry,
        buildActionBrief(
          state.entries,
          state.referenceBindings,
          state.entry,
          next,
          projectDialog,
          validation.issues,
        ),
      );
    } catch (error) {
      return this.#storeActionBrief(
        projectDialog,
        state.entry,
        buildPoisonedActionBrief(
          state.entries,
          state.referenceBindings,
          state.entry,
          rollback,
          projectDialog,
          // On exit the suspended frame is the terminal child, while the
          // next evaluation belongs to the caller named by the transition.
          state.snapshot.transition?.position ?? state.snapshot.active,
          error,
        ),
      );
    }
  }

  #getEntry(ref: ArcRef): RegistryEntry {
    const entry = this.#entries.get(ref);
    if (!entry) throw new Error(`Unknown arc: ${formatRef(ref)}`);
    return entry;
  }

  #assertInitialized(): void {
    if (!this.#initialized) {
      throw new Error("Runtime.init() must succeed before execution");
    }
  }

  #storeTriggerBrief(
    projectDialog: ProjectDialog,
    built: {
      brief: TriggerBrief;
      traversals: ArcTraversalSet;
      priorReport: TriggerReport;
      candidates: TriggerBriefState["candidates"];
      snapshot: TriggerBriefState["snapshot"];
    },
    triggerEntries: ReadonlyMap<ArcRef, RegistryEntry>,
  ): TriggerBrief {
    this.#triggerBriefState.set(built.brief, {
      projectDialog,
      entries: new Map(this.#entries),
      referenceBindings: this.#referenceBindings,
      triggerEntries: new Map(triggerEntries),
      traversals: built.traversals,
      priorReport: built.priorReport,
      candidates: built.candidates,
      snapshot: built.snapshot,
    });
    return built.brief;
  }

  #triggerEntries(arcRefs: readonly ArcRef[] | undefined) {
    if (arcRefs === undefined) {
      return new Map(
        [...this.#entries.values()].map((entry) => [entry.arc, entry]),
      );
    }
    const entries = new Map<ArcRef, RegistryEntry>();
    for (const arcRef of arcRefs) entries.set(arcRef, this.#getEntry(arcRef));
    return entries;
  }

  #storeActionBrief(
    projectDialog: ProjectDialog,
    entry: RegistryEntry,
    built: BuiltActionOutput,
  ): ActionBrief | TerminalBrief {
    if ("snapshot" in built) {
      this.#actionBriefState.set(built.brief, {
        projectDialog,
        entries: new Map(this.#entries),
        referenceBindings: this.#referenceBindings,
        entry,
        traversals: built.traversals,
        snapshot: built.snapshot,
        hostCallValueDemands: new Set(built.hostCallValueDemands),
      });
    }

    return built.brief;
  }
}

/**
 * Re-admits every externally restored cell/channel value through the schema in
 * the registered document. `CellValue` describes only the persistence carrier;
 * the declaring spec remains the authority for a concrete slot.
 */
function assertPersistedTraversalValues(
  entries: ReadonlyMap<ArcRef, RegistryEntry>,
  traversals: ArcTraversalSet,
  referenceBindings: ReferenceBindings,
): void {
  const visit = (traversal: Traversal): void => {
    const entry = getEntryForRef(entries, traversal.ref);
    const node =
      entry && getNodeForRef(entries, entry, traversal.ref, referenceBindings);
    if (!entry || !node) {
      throw new Error(
        `Persisted traversal has no registered node: ${formatRef(traversal.ref)}`,
      );
    }

    const cells = new Map(node.cells.map((cell) => [cell.name, cell]));
    for (const [name, value] of Object.entries(traversal.cells)) {
      const spec = cells.get(name);
      if (!spec) {
        throw new Error(
          `Persisted traversal contains undeclared cell ${formatRef(traversal.ref)}.${name}`,
        );
      }
      if (value !== undefined) {
        assertPersistedAdmitted(
          `cell ${formatRef(traversal.ref)}.${name}`,
          spec,
          value,
        );
      }
    }

    const signature = node.signature;
    for (const namespace of ["args", "returns"] as const) {
      for (const [key, link] of Object.entries(
        traversal.enterChannels[namespace],
      )) {
        const spec = getChannelSpec(signature, namespace, key);
        if (!spec) {
          throw new Error(
            `Persisted traversal contains undeclared ${namespace}.${key} binding for ${formatRef(traversal.ref)}`,
          );
        }
        if (link.kind === "value") {
          assertPersistedAdmitted(
            `${namespace}.${key} binding for ${formatRef(traversal.ref)}`,
            spec,
            link.value,
          );
        }
      }
    }
    for (const [key, value] of Object.entries(
      traversal.enterChannels.stagedReturns,
    )) {
      const spec = getChannelSpec(signature, "returns", key);
      if (!spec) {
        throw new Error(
          `Persisted traversal contains undeclared staged returns.${key} for ${formatRef(traversal.ref)}`,
        );
      }
      assertPersistedAdmitted(
        `staged returns.${key} for ${formatRef(traversal.ref)}`,
        spec,
        value,
      );
    }

    assertPersistedFrameValues(entries, traversal, node, referenceBindings);

    traversal.ownedChildren.forEach(visit);
    traversal.ephemeralChildren.forEach(visit);
  };

  traversals.forEach(visit);
}

/** Re-admits value-bearing continuation state before a restored frame runs. */
function assertPersistedFrameValues(
  entries: ReadonlyMap<ArcRef, RegistryEntry>,
  traversal: Traversal,
  node: Node,
  referenceBindings: ReferenceBindings,
): void {
  for (const [id, state] of Object.entries(traversal.frame.actionStates)) {
    if (!state) continue;
    assertPersistedActionState(
      entries,
      traversal,
      node,
      id,
      state,
      referenceBindings,
    );
    if ("preSnapshot" in state && state.preSnapshot) {
      assertPersistedSnapshot(
        entries,
        traversal,
        node,
        state.preSnapshot,
        referenceBindings,
      );
    }
  }

  for (const scoped of Object.values(
    traversal.frame.evaluatorActionStates ?? {},
  )) {
    for (const state of Object.values(scoped ?? {})) {
      if (state && "preSnapshot" in state && state.preSnapshot) {
        assertPersistedSnapshot(
          entries,
          traversal,
          node,
          state.preSnapshot,
          referenceBindings,
        );
      }
    }
  }

  for (const tape of Object.values(traversal.frame.pinTapes ?? {})) {
    for (const pinEntries of Object.values(tape ?? {})) {
      if (!Array.isArray(pinEntries)) {
        throw invalidPersistedState("pin tape entry list is not an array");
      }
      pinEntries.forEach(assertPersistedPinEntry);
    }
  }
}

function assertPersistedActionState(
  entries: ReadonlyMap<ArcRef, RegistryEntry>,
  traversal: Traversal,
  node: Node,
  id: string,
  state: ActionState,
  referenceBindings: ReferenceBindings,
): void {
  const action = findStatefulAction(node.statements, id as ElementId);
  if (state.kind === "batch") {
    if (
      action?.kind !== "batch" ||
      action.id !== id ||
      state.status !== "pending"
    )
      throw invalidPersistedState("invalid batch owner");
    return;
  }

  if (action?.kind === "batch") {
    const member = action.members.find((item) => item.id === id);
    if (!member || member.kind !== state.kind)
      throw invalidPersistedState("invalid batch member");
    if (state.status === "resolved") return;
    if (
      state.kind !== "instruction" ||
      state.status !== "pending" ||
      traversal.frame.actionStates[action.id]?.kind !== "batch"
    )
      throw invalidPersistedState("invalid pending batch member");
    return;
  }

  if (state.kind === "host-call") {
    const hostCall =
      findHostCall(node.statements, id as ElementId) ??
      findHostCallInEffects(node.effects ?? [], id as ElementId);
    if (!hostCall) {
      throw invalidPersistedState(
        `host-call state ${JSON.stringify(id)} has no matching action`,
      );
    }
    assertPersistedHostCallState(
      entryForTraversal(entries, traversal),
      hostCall,
      state,
      referenceBindings,
    );
  }

  if (state.kind === "map" && state.map) {
    if (action?.kind !== "map") {
      throw invalidPersistedState(
        `$map state ${JSON.stringify(id)} has no action`,
      );
    }
    assertPersistedMapState(
      entries,
      traversal,
      node,
      action,
      state.map,
      referenceBindings,
    );
  }

  if (
    (state.kind === "enter-node" || state.kind === "enter-loop") &&
    state.stagedReturns
  ) {
    if (action?.kind !== state.kind) {
      throw invalidPersistedState(
        `${state.kind} state ${JSON.stringify(id)} has no matching action`,
      );
    }
    const target = boundReference(referenceBindings, action.target).node;
    for (const [key, value] of Object.entries(state.stagedReturns)) {
      const spec = getChannelSpec(target.signature, "returns", key);
      if (!spec) {
        throw invalidPersistedState(
          `${state.kind} state contains undeclared staged returns.${key}`,
        );
      }
      assertPersistedAdmitted(`staged returns.${key}`, spec, value);
    }
  }
}

function entryForTraversal(
  entries: ReadonlyMap<ArcRef, RegistryEntry>,
  traversal: Traversal,
): RegistryEntry {
  const entry = getEntryForRef(entries, traversal.ref);
  if (!entry) {
    throw invalidPersistedState(
      `traversal ${formatRef(traversal.ref)} has no registered Arc`,
    );
  }
  return entry;
}

function assertPersistedHostCallState(
  entry: RegistryEntry,
  action: HostCall,
  state: Extract<ActionState, { kind: "host-call" }>,
  referenceBindings: ReferenceBindings,
): void {
  if (state.status === "resolved") {
    assertExactPersistedKeys(
      state,
      ["kind", "status"],
      "resolved host-call state",
    );
    return;
  }
  if (state.status !== "pending") {
    throw invalidPersistedState("host-call state has an invalid status");
  }
  assertExactPersistedKeys(
    state,
    ["kind", "status", "call"],
    "pending host-call state",
  );
  if (
    !state.call ||
    typeof state.call !== "object" ||
    Array.isArray(state.call)
  ) {
    throw invalidPersistedState("pending host-call capture is not an object");
  }
  assertExactPersistedKeys(
    state.call,
    ["arguments", "hostParams", "guidance"],
    "pending host-call capture",
    ["arguments"],
  );

  if (!Array.isArray(state.call.arguments)) {
    throw invalidPersistedState("pending host-call arguments are not an array");
  }
  const resolution = resolveHostOperation(entry.hostModules, action);
  if (resolution.kind === "unresolved") {
    throw invalidPersistedState(
      `pending host call ${[action.module, ...action.target, action.operation].join(".")} has no registered operation`,
    );
  }
  if (
    state.call.arguments.length !== action.arguments.length ||
    !acceptsHostArgumentCount(resolution.operation, state.call.arguments.length)
  ) {
    throw invalidPersistedState(
      "pending host-call arguments do not match the operation arity",
    );
  }
  state.call.arguments.forEach((argument, index) => {
    assertPersistedDurableCarrier(
      `pending host-call argument[${index}]`,
      argument,
    );
    const admission = admitBoundHostArgument(
      action,
      resolution.operation,
      referenceBindings,
      index,
      argument,
    );
    if (!admission.admitted) {
      throw invalidPersistedState(
        `pending host-call argument violates its operation parameter at ${admission.violation.path}: ${admission.violation.detail}`,
      );
    }
  });
  assertPersistedDurableCarrier(
    "pending host-call hostParams",
    state.call.hostParams,
  );
  assertPersistedDurableCarrier(
    "pending host-call guidance",
    state.call.guidance,
  );
  if (
    state.call.guidance !== undefined &&
    !isRenderedSemanticText(state.call.guidance)
  ) {
    throw invalidPersistedState(
      "pending host-call guidance is not rendered semantic text",
    );
  }
}

function assertExactPersistedKeys(
  value: object,
  allowed: readonly string[],
  label: string,
  required: readonly string[] = allowed,
): void {
  const keys = Object.keys(value);
  const allowedKeys = new Set(allowed);
  if (
    keys.some((key) => !allowedKeys.has(key)) ||
    required.some((key) => !Object.hasOwn(value, key))
  ) {
    throw invalidPersistedState(`${label} has an invalid shape`);
  }
}

function assertPersistedMapState(
  entries: ReadonlyMap<ArcRef, RegistryEntry>,
  traversal: Traversal,
  node: Node,
  action: MapAction,
  map: NonNullable<Extract<ActionState, { kind: "map" }>["map"]>,
  referenceBindings: ReferenceBindings,
): void {
  if (
    map.results !==
    (action.results === undefined ? undefined : mapResultsLabel(action.results))
  ) {
    throw invalidPersistedState(
      "$map arena result target does not match its action",
    );
  }

  const lexical = (reference: ArrayReference) =>
    resolveReferenceSpec(reference, {
      cells: [],
      signature: node.signature,
      resolveCell: (name) =>
        findLexicalCellSpec(entries, traversal, name, referenceBindings),
    });
  const receiver = lexical(action.receiver);
  if (!receiver || receiver.type !== "array") {
    throw invalidPersistedState(
      "$map receiver has no registered array authority",
    );
  }
  assertPersistedAdmitted("$map pinned input", receiver, map.pinnedInput);
  if (
    !Number.isSafeInteger(map.nextIndex) ||
    map.nextIndex < 0 ||
    map.nextIndex >= map.pinnedInput.length
  ) {
    throw invalidPersistedState("$map cursor must identify a pending member");
  }
  if (!Array.isArray(map.terminals)) {
    throw invalidPersistedState("$map terminals must be an array");
  }

  if (action.results === undefined) {
    if (
      map.terminals.length !== 0 ||
      map.staged?.set === true ||
      map.staged?.value !== undefined
    ) {
      throw invalidPersistedState(
        "$map forEach arena contains a value without a span.result landing",
      );
    }
    return;
  }

  if (
    map.terminals.length > map.nextIndex ||
    (!action.skipUnset && map.terminals.length !== map.nextIndex)
  ) {
    throw invalidPersistedState(
      "$map retained output count does not match the completed members",
    );
  }
  const result = lexical(
    typeof action.results === "string"
      ? { kind: "cell", name: action.results }
      : action.results,
  );
  if (!result || result.type !== "array") {
    throw invalidPersistedState(
      "$map result has no registered array authority",
    );
  }
  for (const [index, value] of map.terminals.entries()) {
    assertPersistedAdmitted(`$map terminal[${index}]`, result.element, value);
  }
  if (map.staged?.set) {
    if (map.staged.value === undefined) {
      throw invalidPersistedState("$map staged span.result has no value");
    }
    assertPersistedAdmitted(
      "$map staged span.result",
      result.element,
      map.staged.value,
    );
  } else if (map.staged?.value !== undefined) {
    throw invalidPersistedState("$map unset staged result carries a value");
  }
}

function assertPersistedSnapshot(
  entries: ReadonlyMap<ArcRef, RegistryEntry>,
  traversal: Traversal,
  node: Node,
  snapshot: StateSnapshot,
  referenceBindings: ReferenceBindings,
): void {
  const plan = declarationReadSet(
    entries,
    referenceBindings,
    node,
    snapshot.capturingSeg,
  );
  if (!plan) {
    throw invalidPersistedState("pre-snapshot has no registered rewalk plan");
  }

  const expectedCells = new Set(plan.cells);
  for (const [name, value] of Object.entries(snapshot.cells)) {
    if (!expectedCells.has(name)) {
      throw invalidPersistedState(
        `pre-snapshot contains an unplanned cell ${JSON.stringify(name)}`,
      );
    }
    if (value === undefined) continue;
    const spec = findLexicalCellSpec(
      entries,
      traversal,
      name,
      referenceBindings,
    );
    if (!spec) {
      throw invalidPersistedState(
        `pre-snapshot cell ${JSON.stringify(name)} has no registered authority`,
      );
    }
    assertPersistedAdmitted(`pre-snapshot cell ${name}`, spec, value);
  }

  const expectedChannels = new Map<string, ChannelSpec>();
  for (const channel of plan.channels) {
    const key = `${channel.namespace}.${channel.key}`;
    const spec = getChannelSpec(node.signature, channel.namespace, channel.key);
    if (!spec) {
      throw invalidPersistedState(
        `pre-snapshot channel ${key} has no registered authority`,
      );
    }
    expectedChannels.set(key, spec);
  }
  for (const [key, value] of Object.entries(snapshot.channels)) {
    const spec = expectedChannels.get(key);
    if (!spec) {
      throw invalidPersistedState(
        `pre-snapshot contains an unplanned channel ${JSON.stringify(key)}`,
      );
    }
    if (value !== undefined) {
      assertPersistedAdmitted(`pre-snapshot channel ${key}`, spec, value);
    }
  }

  const expectedNodeRefs = expectedSnapshotNodeRefs(
    entries,
    traversal,
    plan,
    referenceBindings,
  );
  for (const [ref, state] of Object.entries(snapshot.nodeStates)) {
    if (!expectedNodeRefs.has(ref as NodeRef)) {
      throw invalidPersistedState(
        `pre-snapshot contains an unplanned node state ${JSON.stringify(ref)}`,
      );
    }
    if (
      state !== undefined &&
      state !== "covered" &&
      state !== "deflected" &&
      state !== "skipped" &&
      state !== "interrupted"
    ) {
      throw invalidPersistedState(
        `pre-snapshot contains invalid node state ${JSON.stringify(state)}`,
      );
    }
  }

  const allowedUnresolved = new Set<string>([
    ...plan.cells.map((name) => `cell:${name}`),
    ...plan.nodeIdentifiers.map((identifier) => `nodeState:${identifier}`),
    ...plan.channels.map(({ namespace, key }) => `channel:${namespace}.${key}`),
  ]);
  if (
    !Array.isArray(snapshot.unresolvedKeys) ||
    snapshot.unresolvedKeys.some(
      (key) => typeof key !== "string" || !allowedUnresolved.has(key),
    )
  ) {
    throw invalidPersistedState(
      "pre-snapshot contains an invalid unresolved key",
    );
  }
}

function expectedSnapshotNodeRefs(
  entries: ReadonlyMap<ArcRef, RegistryEntry>,
  traversal: Traversal,
  plan: NodeReadSet,
  referenceBindings: ReferenceBindings,
): Set<NodeRef> {
  const refs = new Set<NodeRef>();
  const ownerRef = traversalToNodeRef(traversal);
  for (const identifier of plan.nodeIdentifiers) {
    const resolved = resolveOccurrenceRef(
      boundReadSetReference(referenceBindings, plan, identifier),
      ownerRef,
      entries,
      referenceBindings,
    );
    if (resolved)
      refs.add(isArcRef(resolved) ? arcToNodeRef(resolved) : resolved);
  }
  return refs;
}

function findLexicalCellSpec(
  entries: ReadonlyMap<ArcRef, RegistryEntry>,
  traversal: Traversal,
  name: string,
  referenceBindings: ReferenceBindings,
): Cell | undefined {
  let ref: NodeRef | undefined = traversalToNodeRef(traversal);
  while (ref) {
    const entry = getEntryForRef(entries, ref);
    const node = entry && getNodeForRef(entries, entry, ref, referenceBindings);
    const cell = node?.cells.find((candidate) => candidate.name === name);
    if (cell) return cell;
    ref = lexicalParentRef(ref);
  }
  return undefined;
}

/** A batch owns both its pending slot and the slots under its member id prefix. */
function findStatefulAction(
  statements: readonly Statement[],
  id: ElementId,
):
  | Extract<
      ActionStatement,
      { kind: "enter-node" | "enter-loop" | "map" | "batch" }
    >
  | undefined {
  for (const statement of statements) {
    if (
      statement.kind === "batch" &&
      (statement.id === id || id.startsWith(`${statement.id}/`))
    )
      return statement;
    if (
      statement.id === id &&
      (statement.kind === "enter-node" ||
        statement.kind === "enter-loop" ||
        statement.kind === "map")
    ) {
      return statement;
    }
    const nested =
      statement.kind === "if"
        ? [statement.consequent, statement.alternate ?? []]
        : statement.kind === "label" ||
            statement.kind === "invoke" ||
            statement.kind === "map"
          ? [statement.body]
          : [];
    for (const body of nested) {
      const found = findStatefulAction(body, id);
      if (found) return found;
    }
  }
  return undefined;
}

function findHostCall(
  statements: readonly Statement[],
  id: ElementId,
): HostCall | undefined {
  for (const statement of statements) {
    if (statement.id === id && statement.kind === "host-call") return statement;
    const nested =
      statement.kind === "if"
        ? [statement.consequent, statement.alternate ?? []]
        : statement.kind === "label" ||
            statement.kind === "invoke" ||
            statement.kind === "map"
          ? [statement.body]
          : [];
    for (const body of nested) {
      const found = findHostCall(body, id);
      if (found) return found;
    }
  }
  return undefined;
}

function findHostCallInEffects(
  statements: readonly EffectStatement[],
  id: ElementId,
): HostCall | undefined {
  for (const statement of statements) {
    if (statement.id === id && statement.kind === "host-call") return statement;
    const nested =
      statement.kind === "if"
        ? [statement.consequent, statement.alternate ?? []]
        : statement.kind === "label"
          ? [statement.body]
          : [];
    for (const body of nested) {
      const found = findHostCallInEffects(body, id);
      if (found) return found;
    }
  }
  return undefined;
}

function assertPersistedPinEntry(entry: PinEntry): void {
  if (entry.kind === "judgment") {
    if (entry.resolved && typeof entry.value !== "boolean") {
      throw invalidPersistedState("resolved judgment pin is not boolean");
    }
    if (!entry.resolved && entry.value !== undefined) {
      throw invalidPersistedState("pending judgment pin carries a value");
    }
    return;
  }

  if (entry.kind === "value") {
    if (!Number.isSafeInteger(entry.subtreeSize) || entry.subtreeSize < 1) {
      throw invalidPersistedState("value pin has an invalid subtree size");
    }
  }
  if (entry.resolved && typeof entry.hasValue !== "boolean") {
    throw invalidPersistedState("resolved value pin has no setness encoding");
  }
  if (entry.hasValue === true) {
    if (entry.value === undefined) {
      throw invalidPersistedState("set value pin has no carrier");
    }
    assertPersistedDurableCarrier("pin", entry.value);
  } else if (entry.value !== undefined) {
    throw invalidPersistedState("unset or pending value pin carries a carrier");
  }
}

function assertPersistedAdmitted(
  label: string,
  spec: CellSpec | ChannelSpec,
  value: unknown,
): void {
  assertPersistedDurableCarrier(label, value);
  const admission = admitValue(spec, value);
  if (!admission.admitted) {
    const { detail, path } = admission.violation;
    throw invalidPersistedState(
      `${label} violates its ${spec.type} guarantee${path === "$" ? "" : ` at ${path}`}: ${detail}`,
    );
  }
}

function assertPersistedDurableCarrier(label: string, value: unknown): void {
  const issue = firstInvalidPayloadValue(value);
  if (issue) {
    throw invalidPersistedState(
      `${label} is not a durable carrier at ${issue.path}: ${issue.detail}`,
    );
  }
  const nonFinite = firstNonFiniteNumberPath(value);
  if (nonFinite !== undefined) {
    throw invalidPersistedState(
      `${label} contains a non-finite number at ${nonFinite}`,
    );
  }
}

function invalidPersistedState(detail: string): Error {
  return new Error(`Invalid persisted traversal state: ${detail}`);
}

export type {
  ActionBrief,
  ActionMove,
  ActionPoisonReason,
  ActionReport,
  ArrayObservationMeta,
  ArtifactObservationMeta,
  HostCallBrief,
  HostCallReport,
  InstructionBrief,
  InstructionPostcheck,
  InstructionReport,
  JudgmentBrief,
  NodeTransition,
  ObservationBrief,
  ObservationGroupBrief,
  ObservationGroupField,
  ObservationGroupReport,
  ObservationMeta,
  ObservationReport,
  ProjectDialog,
  RuntimeIssue,
  ScalarObservationMeta,
  StructObservationField,
  StructObservationMeta,
  TerminalBrief,
  TriggerBrief,
  TriggerReport,
  UnionObservationMeta,
} from "../types/host-interaction.js";
export type { WriteDiffMode } from "../types/ir.js";
export type {
  ArcRef,
  ArcTraversal,
  ArcTraversalSet,
  BriefId,
  DeflectionContext,
  NodeRef,
  NodeState,
  RuntimeDocumentIssue,
  RuntimeRegistrationIssue,
  RuntimeRegistryIssue,
  TransitionStretch,
} from "../types/runtime.js";
export { isPrimitiveArrayValue, isPrimitiveValue } from "../types/value.js";
export type {
  ArrayElementValue,
  ArrayValue,
  ArtifactValue,
  CellValue,
  Dialog,
  DialogCursor,
  DialogTurn,
  ObservedStructValue,
  ObservedValue,
  PayloadValue,
  PrimitiveArrayValue,
  PrimitiveValue,
  SemanticText,
  SemanticTextPart,
  StructValue,
} from "../types/value.js";
export { createArtifactValue, isArtifactValue, pathOfArtifactValue };
