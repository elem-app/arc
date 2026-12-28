import { hmd, hostCallReturnSpec } from "arc/host-utils";
import {
  analyzeDocument,
  parse,
  type DocumentAnalysis,
  type ValueExpression,
} from "arc/parser";
import type * as RuntimeTypes from "arc/runtime";
import { Runtime } from "arc/runtime";
import type * as Types from "arc/types";

const document: Types.Document = parse('"arc"; function Main() {}');
const analysis: DocumentAnalysis = analyzeDocument(document);
const requiresPostBindingValidation: boolean =
  analysis.requiresPostBindingValidation;
const module: Types.HostModuleSpec = hmd.define({ value: () => hmd.Num() });
const runtime = new Runtime({ hostModules: new Map([["values", module]]) })
  .add("consumer", document)
  .init();
const dialog: RuntimeTypes.Dialog = {
  cursor: { user: 0, self: 0 },
  lastTurns: [],
};
const projectDialog: RuntimeTypes.ProjectDialog = () => dialog;
const result: RuntimeTypes.ActionBrief | RuntimeTypes.TerminalBrief =
  runtime.enterArc("arc:consumer:Main", projectDialog);
const issues: RuntimeTypes.RuntimeIssue[] = result.issues;
const state: Types.NodeState | undefined = result.traversals[0]?.state;
const value: Types.CellValue = 1;
const expression: ValueExpression = { kind: "literal", value };

// An observed primitive array can land in storage. An Artifact array is storage-only.
declare const artifact: Types.ArtifactValue;
const element: Types.ArrayElementSpec = { type: "artifact" };
const spec: Types.ArraySpec = { type: "array", element };
const stored: RuntimeTypes.ArrayValue = [artifact] satisfies Types.ArrayValue;
const observed: RuntimeTypes.PrimitiveArrayValue = [
  "plain",
  1,
  true,
] satisfies Types.PrimitiveArrayValue;
const fromObservation: Types.ArrayValue = observed;
// @ts-expect-error Artifact is outside the primitive array domain.
const invalidPrimitive: Types.PrimitiveArrayValue = [artifact];

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type Assert<T extends true> = T;
type SharedTypes = [
  Assert<Equal<Types.ProjectDialog, RuntimeTypes.ProjectDialog>>,
  Assert<Equal<Types.ArrayValue, RuntimeTypes.ArrayValue>>,
  Assert<Equal<Types.PrimitiveArrayValue, RuntimeTypes.PrimitiveArrayValue>>,
  Assert<Equal<Types.StructValue, RuntimeTypes.StructValue>>,
  Assert<Equal<Types.ArrayObservationMeta, RuntimeTypes.ArrayObservationMeta>>,
  Assert<
    Equal<Types.StructObservationMeta, RuntimeTypes.StructObservationMeta>
  >,
  Assert<
    Equal<Types.StructObservationField, RuntimeTypes.StructObservationField>
  >,
  Assert<Equal<Types.ObservedValue, RuntimeTypes.ObservedValue>>,
  Assert<Equal<Types.ObservedStructValue, RuntimeTypes.ObservedStructValue>>,
  Assert<Equal<Types.UnionObservationMeta, RuntimeTypes.UnionObservationMeta>>,
];
type UnionMembers = [
  Assert<
    Types.UnionCell extends Extract<Types.CellSpec, { type: "union" }>
      ? true
      : false
  >,
  Assert<
    Equal<
      Extract<
        Types.ObservableScalar | Types.ScalarSpec | Types.ScalarObservationMeta,
        { type: "union" }
      >,
      never
    >
  >,
  Assert<Equal<Types.UnionSpec["members"][number], Types.ScalarSpec>>,
  Assert<
    Equal<
      Extract<"observing", keyof Types.ObservableUnion["members"][number]>,
      never
    >
  >,
  Assert<
    Equal<
      Types.UnionObservationMeta["members"][number],
      Types.ScalarObservationMeta
    >
  >,
];

const dependent: Types.HostModuleSpec = hmd.define({
  fork: (target = hmd.ArcRef(), requests = hmd.Array(hmd.ArgsOf(target))) =>
    hmd.Array(hmd.ReturnsOf(target)),
  nest: (a = hmd.ArcRef(), b = hmd.ArcRef()) =>
    hmd.Struct({ input: hmd.ArgsOf(a), output: hmd.Array(hmd.ReturnsOf(b)) }),
});
type DeclaredResult = NonNullable<Types.HostOperationSpec["returns"]>;
type Derived = Types.ArgsOfSpec | Types.ReturnsOfSpec;
// Distribute over both markers so admitting either one at any depth fails the check.
type MarkersAtDepth<T> = T extends unknown
  ?
      | T
      | { type: "array"; element: T }
      | { type: "struct"; fields: { nested: T } }
      | { type: "struct"; fields: { nested: { type: "array"; element: T } } }
  : never;
type CheckHostTypes = [
  Assert<
    Equal<
      Extract<MarkersAtDepth<Derived>, DeclaredResult>,
      MarkersAtDepth<Derived>
    >
  >,
  Assert<
    Equal<
      Extract<
        MarkersAtDepth<Derived>,
        | Types.ChannelSpec
        | Types.CellSpec
        | Types.NodeSignature["args"][string]
        | Types.NodeSignature["returns"][string]
      >,
      never
    >
  >,
  Assert<
    Equal<
      Extract<
        | Types.ArcRefSpec
        | { type: "array"; element: Types.ArraySpec }
        | { type: "array"; element: Types.IndexSpec }
        | { type: "array"; element: Types.DialogCursorSpec }
        | { type: "struct"; fields: { x: Types.IndexSpec } }
        | { type: "struct"; fields: { x: Types.DialogCursorSpec } },
        DeclaredResult
      >,
      never
    >
  >,
];
void dependent;

type DeclaredParameter = Types.HostOperationSpec["parameters"][number];
type Wrapped<T> = T extends unknown
  ?
      | { type: "tuple"; elements: T[] }
      | { type: "omittable"; spec: T }
      | { type: "array"; element: T }
      | { type: "struct"; fields: { field: T } }
  : never;
type CheckParameters = [
  Assert<Equal<DeclaredParameter, Types.HostParameterSpec<Derived>>>,
  Assert<
    Equal<Types.HostParameterSpec, Types.ArcRefSpec | Types.HostFieldSpec>
  >,
  Assert<Equal<Extract<Types.ArcRefSpec, Types.HostFieldSpec<Derived>>, never>>,
  Assert<Equal<Extract<Types.ArcRefSpec, DeclaredParameter>, Types.ArcRefSpec>>,
  Assert<Equal<Extract<Wrapped<Types.ArcRefSpec>, DeclaredParameter>, never>>,
  Assert<Equal<Extract<Wrapped<Derived>, DeclaredParameter>, Wrapped<Derived>>>,
  Assert<
    Equal<
      Extract<
        Derived | Wrapped<Derived> | Wrapped<Types.ArcRefSpec>,
        Types.HostParameterSpec
      >,
      never
    >
  >,
];

function issuedReturnSpec(call: Types.HostCallBrief) {
  const spec = hostCallReturnSpec(
    new Map([["values", module]]),
    call,
    (ref: Types.ArcRef) => runtime.nodeForRef(ref),
  );
  type CheckReturn = Assert<Equal<typeof spec, Types.ChannelSpec | undefined>>;
  return spec;
}
void issuedReturnSpec;
