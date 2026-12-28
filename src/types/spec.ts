/** Arc spec type vocabulary, basic guards, and structural conversions. */

import { fieldAtPath, type StructShape, type UnionShape } from "./shape.js";

/** Numeric constraints applied only when accepting an observation result. */
export type NumberObserveAsConstraint =
  | { kind: "number"; min?: number; max?: number }
  | { kind: "integer"; min?: number; max?: number };

/** Scalar constraints shared by cell and channel guarantees. */
export type ScalarSpec =
  | { type: "boolean" }
  | { type: "string" }
  | { type: "enum"; values: string[] }
  | { type: "number"; observeAs?: NumberObserveAsConstraint };

/** Ordered scalar alternatives eligible at an observable value position. */
export type UnionSpec = UnionShape<ScalarSpec>;

/** Whether a spec may be a union member. */
export function isUnionMemberSpec(spec: {
  type?: unknown;
}): spec is ScalarSpec {
  return (
    spec.type === "boolean" ||
    spec.type === "string" ||
    spec.type === "enum" ||
    spec.type === "number"
  );
}

/** Guarantee declared by an artifact cell or channel. */
export type ArtifactSpec = { type: "artifact" };

/** Non-negative integer guarantee declared by an `Index()` channel. */
export type IndexSpec = { type: "index" };

/** Guarantee declared by a dialog-cursor cell or channel. */
export type DialogCursorSpec = { type: "dialogCursor" };

/**
 * Immediate element guarantees supported by Arc arrays: scalar, union, artifact,
 * or struct. Host declarations can supply additional record expressions in T.
 */
export type ArrayElementSpec<T = never> =
  | ScalarSpec
  | UnionSpec
  | ArtifactSpec
  | StructSpec<T>
  | T;

/** One array level, carrying the same record expressions into its elements. */
export type ArraySpec<T = never> = {
  type: "array";
  element: ArrayElementSpec<T>;
};

/**
 * A struct field admits array elements and one array level, including records described by T.
 */
export type StructFieldSpec<T = never> = ArrayElementSpec<T> | ArraySpec<T>;

/**
 * Named-field record with T propagated into all nested fields. A
 * value carries exactly the declared fields, each with a concrete value.
 */
export type StructSpec<T = never> = StructShape<StructFieldSpec<T>>;

/**
 * Guarantee declared by a semantically observable cell.
 */
export type ObservableCellSpec = StructFieldSpec;

/** Guarantee declared by a local-only cell. */
export type LocalCellSpec = DialogCursorSpec;

/** Read/write guarantee declared by an Arc cell. */
export type CellSpec = ObservableCellSpec | LocalCellSpec;

/** A concrete Arc channel by default. Host results supply additional struct expressions through T. */
export type ChannelSpec<T = never> =
  | StructFieldSpec<T>
  | DialogCursorSpec
  | IndexSpec;

/** Required positional parameter accepting a direct Arc root reference. */
export type ArcRefSpec = { type: "arcRef" };

/** Complete argument record of the ArcRef at the zero-based parameter index. */
export type ArgsOfSpec = { type: "argsOf"; parameter: number };

/** Complete return record of the ArcRef at the zero-based parameter index. */
export type ReturnsOfSpec = { type: "returnsOf"; parameter: number };

/** A concrete host value by default. T admits record expressions in declarations. */
export type HostValueSpec<T extends ArgsOfSpec | ReturnsOfSpec = never> =
  | T
  | ScalarSpec
  | UnionSpec
  | ArtifactSpec
  | DialogCursorSpec
  | IndexSpec
  | { type: "array"; element: HostValueSpec<T> }
  | { type: "tuple"; elements: HostValueSpec<T>[] }
  | StructShape<HostFieldSpec<T>>
  | { type: "semanticText" };

/** A required or omittable value in a host struct field. */
export type HostFieldSpec<T extends ArgsOfSpec | ReturnsOfSpec = never> =
  | HostValueSpec<T>
  | { type: "omittable"; spec: HostValueSpec<T> };

/**
 * A positional host operation parameter.
 *
 * Only a required parameter can accept an ArcRef.
 * */
export type HostParameterSpec<T extends ArgsOfSpec | ReturnsOfSpec = never> =
  | ArcRefSpec
  | HostFieldSpec<T>;

/** Callable member selected by an authored host action. */
export type HostOperationSpec = {
  kind: "operation";
  parameters: HostParameterSpec<ArgsOfSpec | ReturnsOfSpec>[];
  returns?: ChannelSpec<ArgsOfSpec | ReturnsOfSpec>;
};

/** Nested namespace within a host module. */
export type HostNamespaceSpec = {
  kind: "namespace";
  members: Record<string, HostOperationSpec | HostNamespaceSpec>;
};

/** Normalized callable surface of one injected `host:*` module. */
export type HostModuleSpec = HostNamespaceSpec;

/** Exact normalized host-module shape violation. */
export type HostModuleSpecIssue = {
  code: "invalid-host-module-spec";
  path: string;
  detail: string;
};

/** Semantic spec-shape violation not excluded by the TypeScript union. */
export type SpecViolation = {
  code: "invalid-spec-shape" | "empty-enum" | "duplicate-enum-value";
  detail: string;
};

export function isObservableCellSpec(
  spec: CellSpec,
): spec is ObservableCellSpec {
  return spec.type !== "dialogCursor";
}

/** Whether a channel guarantee may declare a struct field. */
export function isStructFieldSpec(spec: ChannelSpec): spec is StructFieldSpec {
  switch (spec.type) {
    case "dialogCursor":
    case "index":
      return false;
    default:
      return true;
  }
}

export function isSettableCellSpec(spec: CellSpec): boolean {
  return isObservableCellSpec(spec) || spec.type === "dialogCursor";
}

/** Projects a cell guarantee into the corresponding channel-shaped guarantee. */
export function cellSpecToChannelSpec(spec: CellSpec): ChannelSpec {
  switch (spec.type) {
    case "union":
      return unionSpecOf(spec);
    case "boolean":
      return { type: "boolean" };
    case "string":
      return { type: "string" };
    case "enum":
      return { type: "enum", values: spec.values };
    case "number":
      return { type: "number" };
    case "dialogCursor":
      return { type: "dialogCursor" };
    case "artifact":
      return { type: "artifact" };
    case "array":
      return {
        type: "array",
        element: arrayElementSpecOf(spec.element),
      };
    case "struct":
      return structSpecOf(spec);
  }
}

/** Resolves the guarantee of a non-empty field path inside a struct. */
export function fieldSpecAt(
  spec: StructSpec,
  path: readonly string[],
): StructFieldSpec | undefined {
  return fieldAtPath(spec, path, (field) =>
    field.type === "struct" ? field : undefined,
  );
}

/** Projects a struct declaration into its bare recursive value guarantee. */
export function structSpecOf(spec: StructSpec): StructSpec {
  return {
    type: "struct",
    fields: Object.fromEntries(
      Object.entries(spec.fields).map(([name, field]) => [
        name,
        fieldSpecOf(field),
      ]),
    ),
  };
}

/** Projects one struct field declaration into its bare value guarantee. */
export function fieldSpecOf(spec: StructFieldSpec): StructFieldSpec {
  switch (spec.type) {
    case "union":
      return unionSpecOf(spec);
    case "struct":
      return structSpecOf(spec);
    case "array":
      return { type: "array", element: arrayElementSpecOf(spec.element) };
    case "artifact":
      return { type: "artifact" };
    default:
      return scalarSpecOf(spec);
  }
}

function arrayElementSpecOf(spec: ArrayElementSpec): ArrayElementSpec {
  if (spec.type === "artifact") return { type: "artifact" };
  return spec.type === "struct"
    ? structSpecOf(spec)
    : spec.type === "union"
      ? unionSpecOf(spec)
      : scalarSpecOf(spec);
}

function unionSpecOf(spec: UnionSpec): UnionSpec {
  return { type: "union", members: spec.members.map(scalarSpecOf) };
}

function scalarSpecOf(spec: ScalarSpec): ScalarSpec {
  switch (spec.type) {
    case "boolean":
      return { type: "boolean" };
    case "string":
      return { type: "string" };
    case "enum":
      return { type: "enum", values: spec.values };
    case "number":
      return { type: "number" };
  }
}
