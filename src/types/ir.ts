/**
 * Arc's public structural IR, its structural identities, and the result types
 * produced by document analysis.
 */

import { fieldAtPath, type StructShape, type UnionShape } from "./shape.js";
import {
  isObservableCellSpec,
  isSettableCellSpec,
  type ArtifactSpec,
  type ChannelSpec,
  type DialogCursorSpec,
  type HostModuleSpec,
  type ScalarSpec,
} from "./spec.js";
import type { PayloadValue, PrimitiveValue } from "./value.js";

/**
 * Structural element id: the element's position within its SEG scope, prefixed
 * by the scope's owner chain. Derived from document shape by `stampElementIds`;
 * there is no allocator. Node-relative (every node has a `body/0`); anything
 * crossing nodes pairs the id with a `NodeRef`.
 *
 * Grammar: a scope prefix (`body`, `guard`, `effects`, `trigger`, `catch`,
 * `deflectWhen`, an owner id + `/resolveWhen`/`/deflectWhen`, or an invoke's
 * own id), then `/`-separated steps — a step is a sibling index with a branch
 * tag (`c` consequent, `a` alternate, `l` label body) on every non-terminal
 * step — and an optional `~n` suffix numbering briefable expressions within
 * the statement. Examples: `body/0c/1`, `guard/0`, `body/2/0` (invoke body),
 * `body/3/resolveWhen/0`, `body/0~0`. The alphabet excludes `.` `:` `[` `]`
 * `#` so ids embed safely in refs and brief ids. Consumers never parse ids;
 * `qualifiedBriefSite` is the only manipulation.
 */
export type ElementId = string & { readonly __elementId: unique symbol };

/** Internal sentinel placed on IR before `stampElementIds` assigns final ids. */
export const UNSTAMPED_ID = "" as ElementId;

/**
 * Flattened string key for one SEG consultation instance on a node frame —
 * keys `evaluatorActionStates` and `pinTapes`. Built by the runtime SEG-key
 * constructors from the live statement the walk is standing at or, for
 * catch-deflection, from a `DeflectionContext` (one-way, struct → string; never
 * parsed back). Equal to the authored scope id for every scope except
 * catch-deflection, which embeds the runtime origin/from refs so a different
 * deflection opens a fresh consultation.
 *
 * A key is never derived from a `SegId`: `SegId` routes resume structurally,
 * and a walk that needs a key already holds the statement it is built from.
 */
export type SegKey = string & { readonly __segKey: unique symbol };

/** 1-based source position retained for parser diagnostics. */
export type SourcePosition = {
  line: number;
  column: number;
};

/** Source span retained on parsed nodes for author-facing errors. */
export type SourceRange = {
  start: SourcePosition;
  end: SourcePosition;
};

/** Document-validation issue, optionally tied to an authored source range. */
export type ValidationIssue = {
  code: string;
  message: string;
  loc?: SourceRange;
};

/**
 * Static lint issue derived from coherent Arc IR. Severity runs
 * `notice` through `warning` to `error`, which marks a construct that cannot
 * behave coherently.
 */
export type LintIssue = {
  code: string;
  severity: "notice" | "warning" | "error";
  message: string;
  loc?: SourceRange;
};

/** The two typed channel namespaces a node body can read and write. */
export type ChannelNamespace = "args" | "returns";

/**
 * A node's typed channel signature: the `args` it reads and the `returns` it
 * writes, each a map from channel key to its schema. Carried on
 * `Node.signature`, so it travels with the parsed `Document`.
 */
export type NodeSignature = {
  args: Record<string, ChannelSpec>;
  returns: Record<string, ChannelSpec>;
};

/** Returns the spec of an own channel key declared by the node signature. */
export function getChannelSpec(
  signature: NodeSignature | undefined,
  namespace: ChannelNamespace,
  key: string,
): ChannelSpec | undefined {
  const schema = signature?.[namespace];
  return schema && Object.hasOwn(schema, key) ? schema[key] : undefined;
}

/**
 * The source an `$enter(...)` channel key binds to. Discriminated so every
 * binding-resolution site handles each source exhaustively:
 *
 * - `cell` — a caller lexical cell, the ordinary binding.
 * - `argsProjection` — the caller forwards one of its own typed `args.*`
 *   channels into the child, resolved through the caller's own link to the
 *   underlying caller cell.
 * - `span` — a member of the owner's `span` namespace. In a `$map` callback the
 *   `map` owner supplies `item`, `index`, and `result`.
 */
export type EnterChannelBindingSource =
  | { kind: "cell"; cell: string }
  | { kind: "argsProjection"; key: string }
  | { kind: "span"; owner: "map"; key: "item" | "index" | "result" };

/**
 * Enter-call channel binding map.
 * key: child channel key.
 * value: the source that key binds to.
 *
 * A shorthand authored entry (`{ report }`) binds a child key to the
 * same-named caller cell; a renamed entry (`{ inputReport: report }`) binds
 * the child key to a differently named caller cell. Within one `returns` map,
 * each caller cell may be bound to at most one key.
 */
export type EnterChannelBindings = Record<string, EnterChannelBindingSource>;

/** Control-transfer target referenced by `$enter(...)` / `$enterLoop(...)`. */
export type EnterTarget = {
  identifier: string;
  imported: boolean;
  mode: "canonical" | "forgetful" | "newcopy";
};

/** Boolean-producing comparison operators allowed in Arc source. */
export type ComparisonOperator = "==" | "!=" | ">" | ">=" | "<" | "<=";

/** Arithmetic operators. Binary + also concatenates two arrays. */
export type ArithmeticOperator = "+" | "-" | "*" | "/" | "%";

/** A binary arithmetic expression at either the local or general value stratum. */
export interface ArithmeticExpression<TExpression> {
  kind: "arithmetic";
  op: ArithmeticOperator;
  left: TExpression;
  right: TExpression;
}

/** A numeric negation expression at either expression stratum. */
export interface NumericUnaryExpression<TExpression> {
  kind: "numericUnary";
  op: "-";
  argument: TExpression;
}

/** A literal value written in an expression position. */
export type LiteralExpression = {
  kind: "literal";
  value: PrimitiveValue | null;
};

/**
 * A literal restricted to strings, for the positions that accept only text.
 * Narrows `LiteralExpression`, so it carries the same `kind`.
 */
export type StringLiteralExpression = { kind: "literal"; value: string };

/** Reference to one declared cell or typed channel. */
export type SlotReference =
  | { kind: "cell"; name: string }
  | { kind: "channel"; namespace: ChannelNamespace; key: string };

/** `span.item`: the element the current `$map` member maps. */
export type SpanItemReference = { kind: "span"; owner: "map"; key: "item" };

/** Read of one element of an array-valued cell, channel, or struct field. */
export type ArrayElementRead = {
  kind: "arrayElementRead";
  array: ArrayReference;
  index: LocalExpression;
};

/**
 * Struct-valued receiver a field reference selects from: a declared cell or
 * channel, one element of a struct array, or the current `$map` element.
 */
export type FieldReceiver =
  | SlotReference
  | ArrayElementRead
  | SpanItemReference;

/**
 * Reference to one declared field inside a struct receiver. `path` names the
 * field at each level, outermost first, and resolves against the receiver's
 * declaration.
 */
export type FieldReference = {
  kind: "field";
  receiver: FieldReceiver;
  path: [string, ...string[]];
};

/**
 * Reference to the array-valued cell, channel, or struct field an element or
 * length read targets.
 */
export type ArrayReference = SlotReference | FieldReference;

/**
 * Output array a `$map` commits: an array cell name, or an array field of a
 * struct cell.
 */
export type MapResultsTarget = string | FieldReference;

/**
 * The cell a `$map` results target writes, or `undefined` for a field whose
 * receiver is not a cell.
 */
export function mapResultsCell(target: MapResultsTarget): string | undefined {
  if (typeof target === "string") return target;
  return target.receiver.kind === "cell" ? target.receiver.name : undefined;
}

/**
 * Canonical label of a `$map` results target: the cell name followed by each
 * field name, dot-separated.
 */
export function mapResultsLabel(target: MapResultsTarget): string {
  if (typeof target === "string") return target;
  return [mapResultsCell(target) ?? "", ...target.path].join(".");
}

/** Tests the current value of a reference against a concrete write guarantee. */
export type SatisfiesExpression = {
  kind: "satisfies";
  receiver: FieldReceiver | FieldReference;
  spec: ChannelSpec;
};

/** Reads the canonical reference of a lexically visible Arc root. */
export type ArcReferenceExpression = {
  kind: "arcRef";
  identifier: string;
};

/** A state read of a lexically bound root or nested node. */
export type NodeStateExpression = {
  kind: "nodeState";
  identifier: string;
};

/** Expressions the runtime resolves locally. */
export type LocalExpression =
  | LiteralExpression
  | SlotReference
  | SatisfiesExpression
  | ArcReferenceExpression
  | { kind: "isUnset"; cell: string }
  | { kind: "channelIsUnset"; namespace: ChannelNamespace; key: string }
  | FieldReference
  | ArrayElementRead
  | { kind: "arrayLength"; array: ArrayReference }
  | { kind: "span"; owner: "map"; key: "item" | "index" }
  | { kind: "deflectionEscaped"; target: EnterTarget }
  | { kind: "dialogCursor" }
  | {
      kind: "dialogTurnsSince";
      metric: "user" | "self" | "total";
      receiver: LocalExpression;
      baseline: LocalExpression;
    }
  | { kind: "scope"; name: "lastUserMessage" | "lastTurns"; count?: number }
  | { kind: "enterCount" }
  | { kind: "interruptionId" }
  | { kind: "interruptionReason" }
  | { kind: "pendingState" }
  | NodeStateExpression
  | ArithmeticExpression<LocalExpression>
  | NumericUnaryExpression<LocalExpression>;

/**
 * A lexical cell root plus zero or more evaluated accesses into its inner value.
 *
 * The root is a statically named cell. Each accessor is evaluated locally when
 * the action reaches the target, so `items[index]` is represented as
 * `["items", { kind: "cell", name: "index" }]`.
 */
export type CellTarget = [root: string, ...accessors: LocalExpression[]];

/** One segment inside a parsed value-position template literal. */
export type ValueStringPart =
  | { kind: "text"; value: string }
  | { kind: "expression"; expression: ValueExpression };

/** Template literal accepted in value positions. */
export type ValueString = {
  kind: "template-string";
  parts: ValueStringPart[];
};

/** Any segment inside a parsed template literal before use-site restriction. */
export type TemplateStringPart =
  | ValueStringPart
  | { kind: "ref"; name: "user" | "self" }
  | { kind: "hostVar"; module: string; path: string[] };

/** Parsed template literal before use-site restriction. */
export type TemplateString = {
  kind: "template-string";
  parts: TemplateStringPart[];
};

/** String accepted in semantic positions. */
export type SemanticString = StringLiteralExpression | TemplateString;

/** Semantic boolean check that may suspend on the brief/report boundary. */
export type JudgeExpression = {
  id: ElementId;
  kind: "judge";
  question: SemanticString;
  loc?: SourceRange;
};

/** Structured argument shape accepted by authored host calls. */
export type HostCallArgument =
  | { kind: "semantic"; value: SemanticString }
  | { kind: "value"; value: ValueExpression }
  | { kind: "array"; elements: HostCallArgument[] }
  | { kind: "object"; value: Record<string, HostCallArgument> };

/** Host-backed operation consumed either as a value or a resolved-once action. */
export type HostCall = {
  id: ElementId;
  kind: "host-call";
  module: string;
  target: string[];
  operation: string;
  arguments: HostCallArgument[];
  loc?: SourceRange;
};

/** Constructs one exact artifact value at the expression's evaluation site. */
export type ArtifactConstructExpression = {
  kind: "artifact";
  path: ValueExpression;
};

/** Static rendering choices for a value and its descendants. */
export type FmtConfig = {
  array?:
    | {
        style?: never;
        separator?: string;
        parentheses?: "" | "[]" | "()" | "{}";
      }
    | { style: "json"; separator?: never; parentheses?: never };
  struct?: { style?: "json" };
  str?: "bare" | "json";
};

/** Formats a value into an ordinary string using static rendering choices. */
export type FmtExpression = {
  kind: "fmt";
  value: ValueExpression;
  config: FmtConfig;
};

/** The boolean predicate produced by authored `Num.isFinite(...)`. */
export type NumIsFiniteExpression = {
  kind: "numIsFinite";
  argument: ValueExpression;
};

/**
 * Constructs one complete struct value from named field expressions. The
 * landing struct declaration decides which fields are required.
 */
export type StructLiteralExpression = {
  kind: "structLiteral";
  fields: Record<string, ValueExpression>;
};

/**
 * Full recursive expression grammar for Arc value positions.
 *
 * Every form evaluates to a value or unset. Direct judge and host-call leaves,
 * and any compound expression containing them, may suspend until the host
 * reports.
 */
export type ValueExpression =
  | LocalExpression
  | JudgeExpression
  | HostCall
  | ArtifactConstructExpression
  | FmtExpression
  | ValueString
  | { kind: "arrayLiteral"; elements: ValueExpression[] }
  | StructLiteralExpression
  | {
      kind: "regexTest";
      pattern: string;
      flags: string;
      target: LocalExpression;
    }
  | {
      kind: "comparison";
      op: ComparisonOperator;
      left: ValueExpression;
      right: ValueExpression;
    }
  | ArithmeticExpression<ValueExpression>
  | NumericUnaryExpression<ValueExpression>
  | NumIsFiniteExpression
  | {
      kind: "logical";
      op: "&&" | "||";
      left: ValueExpression;
      right: ValueExpression;
    }
  | {
      kind: "conditional";
      test: ValueExpression;
      consequent: ValueExpression;
      alternate: ValueExpression;
    }
  | { kind: "unary"; op: "!"; argument: ValueExpression };

/** Scalar declaration with its own observation question. */
export type ObservableScalar = ScalarSpec & {
  observing?: SemanticString;
};

/** An artifact declaration with an optional workspace-path question. */
export type ObservableArtifact = ArtifactSpec & { observing?: SemanticString };

/** A union declaration with ordered members and one observation question. */
export type ObservableUnion = UnionShape<ScalarSpec> & {
  observing?: SemanticString;
};

/**
 * Observable array declaration with one scalar, artifact, union, or struct element guarantee.
 * Every element of a struct array is a complete record.
 */
export type ObservableArray = {
  type: "array";
  element:
    | ObservableScalar
    | ObservableArtifact
    | ObservableUnion
    | ObservableStruct;
};

/**
 * Observable struct declaration: named fields, each recursively observable.
 * `observing` is the whole-record question; each field keeps its own.
 */
export type ObservableStruct = StructShape<Observable> & {
  observing?: SemanticString;
};

/** Declaration of a cell, struct field, or array element that can be observed. */
export type Observable =
  | ObservableScalar
  | ObservableArtifact
  | ObservableUnion
  | ObservableArray
  | ObservableStruct;

/** Resolves the authored declaration of a non-empty field path in a struct. */
export function fieldDeclarationAt(
  struct: ObservableStruct,
  path: readonly string[],
): Observable | undefined {
  return fieldAtPath(struct, path, (field) =>
    field.type === "struct" ? field : undefined,
  );
}

/**
 * Every authored observation question of an observable declaration: its own,
 * its array element's, and each struct field's, recursively.
 */
export function observingQuestions(declaration: Observable): SemanticString[] {
  switch (declaration.type) {
    case "array":
      return observingQuestions(declaration.element);
    case "struct":
      return [
        ...(declaration.observing ? [declaration.observing] : []),
        ...Object.values(declaration.fields).flatMap(observingQuestions),
      ];
    default:
      return declaration.observing ? [declaration.observing] : [];
  }
}

type CellBase = {
  name: string;
  loc?: SourceRange;
};

/** Observable scalar cell declaration visible in the lexical scope of a node. */
export type ScalarCell = ObservableScalar & CellBase;

/**
 * Observable array cell declaration with one scalar, artifact, union, or struct element guarantee.
 */
export type ArrayCell = ObservableArray & CellBase;

/** Observable union cell declaration with one value admitted by its members. */
export type UnionCell = ObservableUnion & CellBase;

/** Observable struct cell declaration with owned nested field state. */
export type StructCell = ObservableStruct & CellBase;

/** Observable cell declaration visible in the lexical scope of a node. */
export type ObservableCell =
  | ScalarCell
  | ArtifactCell
  | UnionCell
  | ArrayCell
  | StructCell;

/** Dialog-cursor cell declaration: a stored coordinate into the visible dialog. */
export type DialogCursorCell = DialogCursorSpec & CellBase;

/** Artifact cell declaration, not the cell's stored runtime value. */
export type ArtifactCell = ObservableArtifact &
  CellBase & {
    initializer?: ArtifactConstructExpression;
  };

/** Local-only cell declaration that cannot be semantically observed. */
export type LocalCell = DialogCursorCell;

/** Cell declaration visible in the lexical scope of a node. */
export type Cell = ObservableCell | LocalCell;

export function isObservableCell(cell: Cell): cell is ObservableCell {
  return isObservableCellSpec(cell);
}

export function isArrayCell(cell: Cell): cell is ArrayCell {
  return cell.type === "array";
}

export function isArtifactCell(cell: Cell): cell is ArtifactCell {
  return cell.type === "artifact";
}

/** A cell that `$set(...)` and `$unset(...)` may target. */
export function isSettableCell(cell: Cell): cell is Cell {
  return isSettableCellSpec(cell);
}

/** A cell that may be read as a value expression. */
export function isValueExpressionCell(cell: Cell): cell is Cell {
  return isObservableCell(cell) || cell.type === "dialogCursor";
}

/** Passive semantic observation. */
export type ObserveAction = {
  id: ElementId;
  kind: "observe";
  target: CellTarget;
  question?: SemanticString;
  /** Overrides the enclosing scope for this observation. */
  hostParams?: PayloadValue;
  loc?: SourceRange;
};

/** Observation with fallback to asking the user. */
export type ObserveOrAskAction = {
  id: ElementId;
  kind: "observeOrAsk";
  target: CellTarget;
  question?: SemanticString;
  /** Overrides the enclosing scope for this observation. */
  hostParams?: PayloadValue;
  loc?: SourceRange;
};

/**
 * Passive semantic observation of several cells as one atomic action.
 *
 * `targets` are bound by same-name binding: the authored object literal
 * `{ a, b }` lists shorthand cell references, so each entry is its own cell
 * target `["a"]` / `["b"]`. Each cell is observed with its own `observing`
 * question. The group has one shared host parameter scope. The host reports every field in one report
 * and the runtime writes them together (see `specs/arc-scripts.md`, Grouped
 * Observation).
 */
export type ObserveGroupAction = {
  id: ElementId;
  kind: "observeGroup";
  targets: CellTarget[];
  /** Overrides the enclosing scope for this observation. */
  hostParams?: PayloadValue;
  loc?: SourceRange;
};

/**
 * Grouped observation with fallback to asking the user. Binding and reporting
 * follow `ObserveGroupAction`; the host may ask the user instead of resolving
 * silently.
 */
export type ObserveOrAskGroupAction = {
  id: ElementId;
  kind: "observeOrAskGroup";
  targets: CellTarget[];
  /** Overrides the enclosing scope for this observation. */
  hostParams?: PayloadValue;
  loc?: SourceRange;
};

/** Cell write performed after its value expression resolves. */
export type SetAction = {
  id: ElementId;
  kind: "set";
  target: CellTarget;
  value: ValueExpression;
  loc?: SourceRange;
};

/** Cell clear whose target accessors are evaluated locally. */
export type UnsetAction = {
  id: ElementId;
  kind: "unset";
  target: CellTarget;
  loc?: SourceRange;
};

/** Transactionally staged write into a declared returns channel. */
export type SetReturnAction = {
  id: ElementId;
  kind: "set-return";
  key: string;
  value: ValueExpression;
  loc?: SourceRange;
};

/**
 * `span.result.$set(...)`: writes the member's evaluator-local output cell
 * inside a `$map` callback.
 */
export type SetSpanAction = {
  id: ElementId;
  kind: "set-span";
  owner: "map";
  value: ValueExpression;
  loc?: SourceRange;
};

/** Labeled break in the action graph. */
export type BreakStatement = {
  id: ElementId;
  kind: "break";
  label: string;
  loc?: SourceRange;
};

/** Return statement inside hook functions. */
export type HookReturnStatement = {
  id: ElementId;
  kind: "return";
  value?: ValueExpression;
  loc?: SourceRange;
};

/**
 * Shared statement skeleton for hook bodies: the universal leaf actions
 * (`observe`, `set`, `unset`) plus control flow (`if`, labeled block, `break`).
 *
 * `Extra` adds the forms a specific hook allows on top of the skeleton. It
 * defaults to `never` and may be a single action or a union; each member must
 * be a discriminated action carrying its own `kind`.
 */
export type HookStatement<Extra extends { kind: string } = never> =
  | ObserveAction
  | ObserveGroupAction
  | SetAction
  | UnsetAction
  | HookIfStatement<Extra>
  | HookLabelStatement<Extra>
  | BreakStatement
  | Extra;

/** Conditional inside hook functions. */
export type HookIfStatement<Extra extends { kind: string } = never> = {
  id: ElementId;
  kind: "if";
  test: ValueExpression;
  consequent: HookStatement<Extra>[];
  alternate?: HookStatement<Extra>[];
  loc?: SourceRange;
};

/** Labeled block inside hook functions. */
export type HookLabelStatement<Extra extends { kind: string } = never> = {
  id: ElementId;
  kind: "label";
  label: string;
  body: HookStatement<Extra>[];
  loc?: SourceRange;
};

/** Statement allowed inside `this.trigger`. */
export type TriggerStatement = HookStatement<HookReturnStatement>;

/** Statement allowed inside `resolveWhen` and `deflectWhen`. */
export type ResolutionStatement = HookStatement<HookReturnStatement>;

/** Statement allowed inside `this.guard`. */
export type GuardStatement = HookStatement<HookReturnStatement>;

/**
 * Statement allowed inside `this.catchDeflection`: the boolean-style hook
 * statements plus `$observeOrAsk(...)`.
 */
export type CatchDeflectionStatement = HookStatement<
  HookReturnStatement | ObserveOrAskAction | ObserveOrAskGroupAction
>;

/** Statement allowed inside `this.catchInterruption`, using the catch hook forms above. */
export type CatchInterruptionStatement = CatchDeflectionStatement;

/**
 * Statement subset allowed in `this.effects`: the shared hook skeleton plus
 * staged returns and standalone host calls.
 */
export type EffectStatement = HookStatement<SetReturnAction | HostCall>;

/** Fields shared by every enter action. */
type EnterActionBase = {
  id: ElementId;
  target: EnterTarget;
  /**
   * Args channel bindings.
   * key: child-side args channel key (`args.<key>`).
   * value: the `EnterChannelBindingSource` the key binds to.
   */
  args?: EnterChannelBindings;
  /**
   * Returns channel bindings.
   * key: child-side returns channel key (`returns.<key>.$set(...)`).
   * value: the `EnterChannelBindingSource` the key binds to.
   */
  returns?: EnterChannelBindings;
  loc?: SourceRange;
};

/**
 * Enter a child node or imported arc from the current action graph.
 *
 * `target.identifier` is a structural reference name resolved from a local
 * declaration or import binding, and is distinct from a display label.
 */
export type EnterNodeAction = EnterActionBase & { kind: "enter-node" };

/** Repeated enter action with caller-authored loop resolution. */
export type EnterLoopAction = EnterActionBase & {
  kind: "enter-loop";
  resolveWhen: ResolutionStatement[];
};

/** Authored instruction emitted from the action graph. */
export type InstructionAction = {
  id: ElementId;
  kind: "instruction";
  mode: "once" | "persistent";
  template: SemanticString;
  // Strictly speaking a hostParams defined in-arc cannot be `undefined` so
  // although PayloadValue covers `undefined`, it is not really expressible
  hostParams?: PayloadValue;
  resolveWhen?: ResolutionStatement[];
  deflectWhen?: ResolutionStatement[];
  /**
   * Set when `deflectWhen` is the node-level default inherited at parse time.
   * Inherited hook IR is shared across every inheriting instruction — its
   * elements keep their `deflectWhen/` scope ids — so the runtime qualifies
   * the hook's brief identity by the owning instruction's consultation
   * instance (`qualifiedBriefSite`) to keep answers from colliding.
   */
  inheritedDeflectWhen?: boolean;
  loc?: SourceRange;
};

/**
 * `invoke(() => { ... })`: an attached statement graph run inline in the
 * enclosing node — same cell scope, running under the enclosing node's
 * traversal, with its own SEG and body statement ids stamped under the
 * enclosing node's space.
 *
 * An invoke is never memoized: each reach of the statement on a fresh walk runs
 * a fresh invocation whose `$` slots resolve once per invocation, and its
 * completion is a sigil-less pin — a rewalk of the enclosing SEG releases it
 * and re-derives the body, while a resume replays it and skips the statement.
 * A blocked invocation resumes itself.
 */
export type InvokeAction = {
  id: ElementId;
  kind: "invoke";
  body: Statement[];
  loc?: SourceRange;
};

/**
 * `arr.$map(callback, results?)`: a `$` resolved-once action that reads one
 * pinned input array, runs its callback once per element, and (when `results`
 * is bound) commits one constructed output array in a single write when it
 * resolves. The result-producing `$filterMap` sets `skipUnset` to collect only
 * members that wrote `span.result`. Both forms may target the receiver.
 *
 * `receiver` is the input array — a lexical array cell, a typed read-only
 * array channel, or an array field of either. `results` is the output array
 * when present: an array cell name, or an array field of a struct cell; omitting
 * it is the forEach shape (members run for their effects, no output, and
 * `span.result` is unbound). `body` is the callback statement graph, run under
 * the invoke dialect, its element ids stamped under this action's id.
 */
export type MapAction = {
  id: ElementId;
  kind: "map";
  receiver: ArrayReference;
  body: Statement[];
  loc?: SourceRange;
} & (
  | { results?: MapResultsTarget; skipUnset?: never }
  | { results: MapResultsTarget; skipUnset: true }
);

/** A direct instruction or observation with its own resolved-once slot. */
export type BatchMember =
  | InstructionAction
  | ObserveAction
  | ObserveOrAskAction
  | ObserveGroupAction
  | ObserveOrAskGroupAction;

/** One or more independent members that must all resolve before continuing. */
export type BatchAction = {
  kind: "batch";
  id: ElementId;
  members: BatchMember[];
  loc?: SourceRange;
};

/** Any executable action statement in a node body. */
export type ActionStatement =
  | ObserveAction
  | ObserveOrAskAction
  | ObserveGroupAction
  | ObserveOrAskGroupAction
  | SetAction
  | UnsetAction
  | SetReturnAction
  | EnterNodeAction
  | EnterLoopAction
  | InstructionAction
  | BatchAction
  | InvokeAction
  | MapAction
  | SetSpanAction
  | HostCall;

/** Control-flow statement in the action graph. */
export type IfStatement = {
  id: ElementId;
  kind: "if";
  test: ValueExpression;
  consequent: Statement[];
  alternate?: Statement[];
  loc?: SourceRange;
};

/** Labeled block in the action graph. */
export type LabelStatement = {
  id: ElementId;
  kind: "label";
  label: string;
  body: Statement[];
  loc?: SourceRange;
};

/** Top-level executable statement inside a node action graph. */
export type Statement =
  | ActionStatement
  | IfStatement
  | LabelStatement
  | BreakStatement;

/**
 * Arc document imported by an Arc document: the root structural identifier
 * (`importedName`) and the local binding used inside the importing document
 * (`localName`).
 */
export type DocumentImport = {
  importedName: string;
  localName: string;
  source: string;
  loc?: SourceRange;
};

/** Host module imported by an Arc document. */
export type HostModuleBinding = {
  module: string;
  localName: string;
  importedName: string;
  source: string;
  loc?: SourceRange;
};

/** How a SEG continues after a resolved action changes its captured read set. */
export type WriteDiffMode = "rewalk" | "advance";

/**
 * Node definition in Arc's public structural IR.
 *
 * `identifier` is the canonical structural identity derived from the JS
 * function declaration name. It is used for references like `$enter(X)` and
 * `X.state`. `displayName` is optional human-facing metadata, used for display
 * only.
 */
// Absence conventions, by kind:
// - Collection fields (`cells`, `statements`, `children`,
//   `imports`) are always present and empty when the node declares none, so a
//   walk can iterate them unguarded.
// - Hook fields (`trigger`, `deflectWhen`, `catchDeflection`, `catchInterruption`,
//   `guard`, `effects`) are absent when undeclared, because "no hook" and "an
//   empty hook" differ — an empty hook body would consult and return nothing.
// - `hostParams` is optional for the same reason.
export type Node = {
  identifier: string;
  displayName?: string;
  description?: string;
  guidance?: SemanticString;
  hostParams?: PayloadValue;
  forgetfulEntry: boolean;
  /**
   * Allows flipping write-diff behavior for this node. Authored `rewalk`
   * support will be added later.
   */
  writeDiffMode: WriteDiffMode;
  /** Typed `args`/`returns` channel schema declared by the node parameters. */
  signature?: NodeSignature;
  cells: Cell[];
  statements: Statement[];
  children: Node[];
  imports: string[];
  trigger?: TriggerStatement[];
  deflectWhen?: ResolutionStatement[];
  catchDeflection?: CatchDeflectionStatement[];
  catchInterruption?: CatchInterruptionStatement[];
  guard?: GuardStatement[];
  effects?: EffectStatement[];
  loc?: SourceRange;
};

/**
 * Public structural IR for one Arc source, with imports and root nodes.
 *
 * Each top-level function declaration is an arc candidate. Nested function
 * declarations remain child nodes of their containing root or node.
 *
 * Imports track both the root structural identifier (`importedName`) and
 * the local binding used inside the current document (`localName`).
 */
export type Document = {
  imports: DocumentImport[];
  hostModules: HostModuleBinding[];
  roots: Node[];
};

/**
 * Static read-set for one lexical node: the traversal-visible state that some
 * branch the node can reach actually reads — cell names, the identifiers
 * whose node outcome (`X.state`) is read, and channel reads.
 *
 * Completeness is a correctness requirement: a missed read drops a key from the
 * enter pre-snapshot, so a change to it goes undetected and the enclosing SEG
 * under-rewalks.
 *
 * `Dialog` reads are excluded. The dialog advances on every turn, so bracketing
 * it would rewalk every cross-turn resolution and release every pinned value.
 * Dialog-gated branches rebind on the next rewalk driven by a state change, and
 * trigger consultations carry per-turn reactivity.
 */
export type NodeReadSet = {
  cells: string[];
  nodeIdentifiers: string[];
  channels: { namespace: ChannelNamespace; key: string }[];
};

/**
 * Document-wide static re-walk plan: each node's read-sets, keyed by the
 * capturing SEG.
 *
 * Keyed by `Node` identity: the analysis runs in the parser over source-less IR
 * (no runtime `NodeRef` available), and the runtime resolves a traversal back to
 * its declaring `Node` — the same object — so `newcopy`/`forgetful` targets
 * resolve to their real node and still find their plan entry.
 *
 * Within a node, one entry per capturing SEG: the node body under
 * `nodeSegKey("body")` and each invoke body under `invokeSegKey(id)`. The body
 * entry includes its invoke bodies' reads transitively — an invoke re-runs
 * whenever the enclosing SEG re-walks, so a change to anything a body reads must
 * re-walk it — while each invoke entry scopes that body's own reads (nested
 * invokes included) for brackets taken inside it.
 *
 * Held in `Map`s: a plan is derived per document at analysis time and never
 * serialized, and keying on `Node` identity requires a `Map`.
 */
export type DocumentRewalkPlan = {
  bySeg: Map<Node, Map<SegKey, NodeReadSet>>;
};

/**
 * Products of one reference-resolving analysis walk over a document:
 * validation issues, lint issues, the need for post-binding validation and
 * the static re-walk plan. None is stored on or mutates the input `Document`.
 */
export type DocumentAnalysis = {
  issues: ValidationIssue[];
  lintIssues: LintIssue[];
  rewalkPlan: DocumentRewalkPlan;
  /** True when validation must run again after cross-document references bind. */
  requiresPostBindingValidation: boolean;
};

/** Optional external authorities supplied to document analysis. */
export type DocumentAnalysisOptions = {
  /** Presence makes host-module analysis definitive, including for an empty map. */
  hostModules?: ReadonlyMap<string, HostModuleSpec>;
  /** Resolve an imported root reference when analyzing a bound document. */
  resolveImportedArc?: (site: ArcReferenceExpression) => Node | undefined;
};
