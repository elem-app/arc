import { hmd } from "arc/host-utils";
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
