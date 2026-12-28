import { cloneParameterSpec } from "../spec/host-operations.js";
import { isStructFieldName } from "../spec/struct.js";
import { validateHostModuleSpec, validateSpec } from "../spec/validation.js";
import {
  isUnionMemberSpec,
  type ArcRefSpec,
  type ArgsOfSpec,
  type ChannelSpec,
  type HostFieldSpec,
  type HostModuleSpec,
  type HostNamespaceSpec,
  type HostOperationSpec,
  type HostParameterSpec,
  type HostValueSpec,
  type ReturnsOfSpec,
  type ScalarSpec,
  type UnionSpec,
} from "../types/spec.js";

declare const tokenType: unique symbol;

type DeclarationToken<
  Spec extends HostParameterSpec<ArgsOfSpec | ReturnsOfSpec> =
    HostParameterSpec<ArgsOfSpec | ReturnsOfSpec>,
> = {
  readonly [tokenType]: Spec;
};

/** The spec a declaration token carries. */
type TokenSpec<Token> =
  Token extends DeclarationToken<infer Spec> ? Spec : never;

/** The struct spec `hmd.Struct(fields)` captures, field by field. */
type StructTokenSpec<
  Fields extends Readonly<
    Record<string, DeclarationToken<HostFieldSpec<ArgsOfSpec | ReturnsOfSpec>>>
  >,
> = {
  type: "struct";
  fields: { -readonly [Name in keyof Fields]: TokenSpec<Fields[Name]> };
};

type OperationDeclaration = (
  ...parameters: never[]
) => DeclarationToken<ChannelSpec<ArgsOfSpec | ReturnsOfSpec>> | void;

type NamespaceDeclaration = {
  readonly [name: string]: NamespaceDeclaration | OperationDeclaration;
};

type CaptureFrame = {
  path: string;
  tokens: DeclarationToken[];
};

type TokenRecord = {
  frame: CaptureFrame;
  spec: HostParameterSpec<ArgsOfSpec | ReturnsOfSpec>;
};

type DeclarationError = Error & {
  code: "HOST_MODULE_DECLARATION";
  path: string;
};

const tokenRecords = new WeakMap<object, TokenRecord>();
const declarationErrors = new WeakSet<Error>();
const asyncFunctionPrototype = Object.getPrototypeOf(async function () {});

let activeCapture: CaptureFrame | undefined;

/** Defines one normalized host-module declaration from HMD notation. */
function define<const Declaration extends NamespaceDeclaration>(
  declaration: Declaration,
): HostModuleSpec {
  if (activeCapture) {
    declarationError(
      activeCapture.path,
      "hmd.define() cannot run inside an operation declaration",
    );
  }
  const spec = normalizeNamespace(declaration, "$", new WeakSet());
  const issue = validateHostModuleSpec(spec)[0];
  if (issue) {
    declarationError(issue.path, issue.detail);
  }
  return spec;
}

function normalizeNamespace(
  value: unknown,
  path: string,
  visiting: WeakSet<object>,
): HostNamespaceSpec {
  const object = inspectNamespace(value, path);
  if (visiting.has(object)) {
    declarationError(path, "cyclic namespace declarations are unsupported");
  }
  visiting.add(object);
  try {
    const members: [string, HostNamespaceSpec | HostOperationSpec][] = [];
    for (const key of Reflect.ownKeys(object)) {
      if (typeof key !== "string") {
        declarationError(path, "symbol member names are unsupported");
      }
      const memberPath = propertyPath(path, key);
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
        declarationError(
          memberPath,
          "members must be enumerable data properties",
        );
      }
      if (key.length === 0 || key.startsWith("$")) {
        declarationError(
          memberPath,
          "member names must be nonempty and cannot begin with $",
        );
      }
      const member = descriptor.value;
      if (typeof member === "function") {
        members.push([key, captureOperation(member, memberPath)]);
      } else {
        members.push([key, normalizeNamespace(member, memberPath, visiting)]);
      }
    }
    return {
      kind: "namespace",
      members: Object.fromEntries(members),
    };
  } catch (error) {
    if (isDeclarationError(error)) throw error;
    declarationError(path, "declaration object could not be inspected", error);
  } finally {
    visiting.delete(object);
  }
}

function inspectNamespace(value: unknown, path: string): object {
  if (!value || typeof value !== "object") {
    declarationError(path, "expected a plain declaration object");
  }
  let array: boolean;
  let prototype: object | null;
  try {
    array = Array.isArray(value);
    prototype = Object.getPrototypeOf(value);
  } catch (error) {
    declarationError(path, "declaration object could not be inspected", error);
  }
  if (array || (prototype !== Object.prototype && prototype !== null)) {
    declarationError(path, "expected a plain declaration object");
  }
  return value;
}

function captureOperation(
  operation: (...parameters: never[]) => unknown,
  path: string,
): HostOperationSpec {
  let prototype: object | null;
  try {
    prototype = Object.getPrototypeOf(operation);
  } catch (error) {
    declarationError(path, "operation function could not be inspected", error);
  }
  if (prototype === asyncFunctionPrototype) {
    declarationError(path, "operation declarations must be synchronous");
  }
  if (activeCapture) {
    declarationError(path, "operation declaration capture cannot be reentered");
  }

  const frame: CaptureFrame = { path, tokens: [] };
  activeCapture = frame;
  let result: unknown;
  try {
    result = operation();
    if (isPromiseLike(result)) {
      void Promise.resolve(result).catch(() => undefined);
      declarationError(path, "operation declarations must be synchronous");
    }
  } catch (error) {
    if (isDeclarationError(error)) throw error;
    declarationError(path, "operation declaration threw during capture", error);
  } finally {
    activeCapture = undefined;
  }

  let parameterTokens = frame.tokens;
  let returns: HostOperationSpec["returns"];
  if (result !== undefined) {
    const resultToken = asToken(result, path, "operation result");
    const record = tokenRecords.get(resultToken as object);
    if (
      !record ||
      record.frame !== frame ||
      frame.tokens[frame.tokens.length - 1] !== resultToken
    ) {
      declarationError(
        path,
        "operation result must be its final captured declaration marker",
      );
    }
    if (!isChannelSpec(record.spec)) {
      declarationError(path, "operation result must be an Arc channel spec");
    }
    parameterTokens = frame.tokens.slice(0, -1);
    returns = cloneParameterSpec(record.spec);
  }

  return {
    kind: "operation",
    parameters: parameterTokens.map((token) => {
      const record = tokenRecords.get(token as object);
      if (!record || record.frame !== frame) {
        declarationError(path, "operation parameter marker is invalid");
      }
      return cloneParameterSpec(record.spec);
    }),
    ...(returns ? { returns } : {}),
  };
}

function createToken<
  Spec extends HostParameterSpec<ArgsOfSpec | ReturnsOfSpec>,
>(
  spec: Spec,
  children: readonly DeclarationToken[] = [],
): DeclarationToken<Spec> {
  const frame = activeCapture;
  if (!frame) {
    declarationError("$", "hmd markers can only be used inside hmd.define()");
  }
  if (children.length > frame.tokens.length) {
    declarationError(frame.path, "composite declaration markers are invalid");
  }
  const offset = frame.tokens.length - children.length;
  for (const [index, child] of children.entries()) {
    const record = tokenRecords.get(child as object);
    if (
      !record ||
      record.frame !== frame ||
      frame.tokens[offset + index] !== child
    ) {
      declarationError(
        frame.path,
        "composite markers must consume their current captured children",
      );
    }
  }
  frame.tokens.splice(offset, children.length);

  const token = Object.freeze({}) as DeclarationToken<Spec>;
  tokenRecords.set(token as object, {
    frame,
    spec: cloneParameterSpec(spec),
  });
  frame.tokens.push(token);
  return token;
}

function scalarToken<
  Spec extends HostParameterSpec<ArgsOfSpec | ReturnsOfSpec>,
>(spec: Spec): DeclarationToken<Spec> {
  return createToken(spec);
}

function enumToken(values: readonly string[]): DeclarationToken<{
  type: "enum";
  values: string[];
}> {
  const copied = inspectStringArray(values, activeCapture?.path ?? "$", "Enum");
  const spec = { type: "enum", values: copied } as const;
  const violation = validateSpec(spec);
  if (violation) {
    declarationError(activeCapture?.path ?? "$", violation.detail);
  }
  return createToken(spec);
}

/** Captures one flat ordered list of scalar alternatives. */
function unionToken(
  members: readonly DeclarationToken<ScalarSpec>[],
): DeclarationToken<UnionSpec> {
  const path = activeCapture?.path ?? "$";
  const children = inspectTokenArray(members, path, "Union");
  if (children.length < 2) {
    declarationError(path, "Union requires at least two scalar members");
  }
  const specs = children.map((child): ScalarSpec => {
    const spec = valueTokenSpec(child, path, "Union");
    if (isUnionMemberSpec(spec)) return spec;
    declarationError(
      path,
      "Union members must be Bool, Str, Enum, or Num markers",
    );
  });
  return createToken({ type: "union", members: specs }, children);
}

/** Refer to a live parameter without consuming it as a composite child. */
function arcRefParameterIndex(target: DeclarationToken<ArcRefSpec>): number {
  const frame = activeCapture;
  const index = frame?.tokens.indexOf(target) ?? -1;
  if (index < 0 || tokenRecords.get(target)?.spec.type !== "arcRef")
    declarationError(
      frame?.path ?? "$",
      "Expected an ArcRef parameter from the current operation",
    );
  return index;
}

function arrayToken<Spec extends HostValueSpec<ArgsOfSpec | ReturnsOfSpec>>(
  element: DeclarationToken<Spec>,
): DeclarationToken<{ type: "array"; element: Spec }> {
  const spec = valueTokenSpec(element, activeCapture?.path ?? "$", "Array");
  return createToken(
    {
      type: "array",
      element: spec as Spec,
    },
    [element],
  );
}

function tupleToken(
  elements: readonly DeclarationToken<
    HostValueSpec<ArgsOfSpec | ReturnsOfSpec>
  >[],
): DeclarationToken<{
  type: "tuple";
  elements: HostValueSpec<ArgsOfSpec | ReturnsOfSpec>[];
}> {
  const copied = inspectTokenArray(
    elements,
    activeCapture?.path ?? "$",
    "Tuple",
  );
  return createToken(
    {
      type: "tuple",
      elements: copied.map((element) =>
        valueTokenSpec(element, activeCapture?.path ?? "$", "Tuple"),
      ),
    },
    copied,
  );
}

function omittableToken(
  value: DeclarationToken<HostValueSpec<ArgsOfSpec | ReturnsOfSpec>>,
): DeclarationToken<{
  type: "omittable";
  spec: HostValueSpec<ArgsOfSpec | ReturnsOfSpec>;
}> {
  const spec = valueTokenSpec(value, activeCapture?.path ?? "$", "Omittable");
  return createToken({ type: "omittable", spec }, [value]);
}

function structToken<
  const Fields extends Readonly<
    Record<string, DeclarationToken<HostFieldSpec<ArgsOfSpec | ReturnsOfSpec>>>
  >,
>(fields: Fields): DeclarationToken<StructTokenSpec<Fields>> {
  const path = activeCapture?.path ?? "$";
  const object = inspectNamespace(fields, path);
  const children: DeclarationToken[] = [];
  const entries: [string, HostFieldSpec<ArgsOfSpec | ReturnsOfSpec>][] = [];
  for (const name of Reflect.ownKeys(object)) {
    if (typeof name !== "string" || !isStructFieldName(name)) {
      declarationError(
        path,
        "Struct field names must be nonempty strings, cannot begin with $, and cannot be __proto__, prototype, constructor, or isUnset",
      );
    }
    const fieldPath = propertyPath(path, name);
    const descriptor = Object.getOwnPropertyDescriptor(object, name);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
      declarationError(
        fieldPath,
        "Struct fields must be enumerable data properties",
      );
    }
    const token = asToken(descriptor.value, fieldPath, "Struct field");
    children.push(token);
    entries.push([name, fieldTokenSpec(token, fieldPath)]);
  }
  // Integer-like object keys enumerate in numeric order, independent of capture order.
  const captured = activeCapture?.tokens ?? [];
  children.sort(
    (left, right) => captured.indexOf(left) - captured.indexOf(right),
  );
  // The captured field specs are exactly `TokenSpec<Fields[Name]>`, which the
  // phantom token type records and `Object.fromEntries` cannot express.
  return createToken(
    { type: "struct", fields: Object.fromEntries(entries) },
    children,
  ) as DeclarationToken<StructTokenSpec<Fields>>;
}

function fieldTokenSpec(
  token: DeclarationToken,
  path: string,
): HostFieldSpec<ArgsOfSpec | ReturnsOfSpec> {
  const { spec } = tokenRecords.get(token)!;
  if (spec.type === "arcRef")
    declarationError(path, "ArcRef requires a top-level required parameter");
  return spec;
}

function valueTokenSpec(
  value: unknown,
  path: string,
  owner: string,
): HostValueSpec<ArgsOfSpec | ReturnsOfSpec> {
  const token = asToken(value, path, `${owner} child`);
  const spec = fieldTokenSpec(token, path);
  if (spec.type === "omittable") {
    declarationError(
      path,
      `${owner} requires a value marker; Omittable is only valid around a whole parameter or Struct field`,
    );
  }
  return spec;
}

function asToken(
  value: unknown,
  path: string,
  owner: string,
): DeclarationToken {
  if (!value || (typeof value !== "object" && typeof value !== "function")) {
    declarationError(path, `${owner} must be a declaration marker`);
  }
  if (!tokenRecords.has(value as object)) {
    declarationError(path, `${owner} must be a declaration marker`);
  }
  return value as DeclarationToken;
}

function inspectStringArray(
  value: readonly string[],
  path: string,
  owner: string,
): string[] {
  const elements = inspectOrdinaryArray(value, path, owner);
  return elements.map((element) => {
    if (typeof element !== "string") {
      declarationError(path, `${owner} values must be strings`);
    }
    return element;
  });
}

function inspectTokenArray(
  value: readonly DeclarationToken[],
  path: string,
  owner: string,
): DeclarationToken[] {
  return inspectOrdinaryArray(value, path, owner).map((element) =>
    asToken(element, path, `${owner} element`),
  );
}

function inspectOrdinaryArray(
  value: readonly unknown[],
  path: string,
  owner: string,
): unknown[] {
  try {
    if (
      !Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Array.prototype
    ) {
      declarationError(path, `${owner} requires an ordinary array`);
    }
    const result: unknown[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
        declarationError(path, `${owner} arrays must be dense enumerable data`);
      }
      result.push(descriptor.value);
    }
    const extra = Reflect.ownKeys(value).find((key) => {
      if (key === "length") return false;
      if (typeof key !== "string") return true;
      const index = Number(key);
      return (
        !Number.isSafeInteger(index) ||
        index < 0 ||
        String(index) !== key ||
        index >= value.length
      );
    });
    if (extra !== undefined) {
      declarationError(path, `${owner} arrays cannot have extra properties`);
    }
    return result;
  } catch (error) {
    if (isDeclarationError(error)) throw error;
    declarationError(path, `${owner} array could not be inspected`, error);
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  if (!value || (typeof value !== "object" && typeof value !== "function")) {
    return false;
  }
  return typeof Reflect.get(value, "then") === "function";
}

function isChannelSpec(
  spec: HostParameterSpec<ArgsOfSpec | ReturnsOfSpec>,
): spec is ChannelSpec<ArgsOfSpec | ReturnsOfSpec> {
  return (
    spec.type === "dialogCursor" ||
    spec.type === "index" ||
    isObservableFieldSpec(spec)
  );
}

/** Whether a host parameter marker can declare an observable Arc struct field. */
function isObservableFieldSpec(
  spec: HostParameterSpec<ArgsOfSpec | ReturnsOfSpec>,
): boolean {
  switch (spec.type) {
    case "boolean":
    case "string":
    case "enum":
    case "number":
    case "artifact":
    case "union":
    case "argsOf":
    case "returnsOf":
      return true;
    case "array":
      return (
        spec.element.type !== "array" && isObservableFieldSpec(spec.element)
      );
    case "struct":
      return Object.values(spec.fields).every(isObservableFieldSpec);
    default:
      return false;
  }
}

function propertyPath(path: string, key: string): string {
  return `${path}[${JSON.stringify(key)}]`;
}

function isDeclarationError(error: unknown): error is DeclarationError {
  return error instanceof Error && declarationErrors.has(error);
}

function declarationError(
  path: string,
  detail: string,
  cause?: unknown,
): never {
  const error = Object.assign(
    new Error(`Invalid host module declaration at ${path}: ${detail}`),
    {
      code: "HOST_MODULE_DECLARATION" as const,
      path,
      ...(cause === undefined ? {} : { cause }),
    },
  );
  declarationErrors.add(error);
  throw error;
}

export const hmd = Object.freeze({
  define,
  /** A required direct root reference. */
  ArcRef: (): DeclarationToken<ArcRefSpec> => createToken({ type: "arcRef" }),
  /** The referenced root's complete argument record. */
  ArgsOf: (
    target: DeclarationToken<ArcRefSpec>,
  ): DeclarationToken<ArgsOfSpec> =>
    createToken({ type: "argsOf", parameter: arcRefParameterIndex(target) }),
  /** The referenced root's complete return record. */
  ReturnsOf: (
    target: DeclarationToken<ArcRefSpec>,
  ): DeclarationToken<ReturnsOfSpec> =>
    createToken({ type: "returnsOf", parameter: arcRefParameterIndex(target) }),
  Bool: () => scalarToken({ type: "boolean" }),
  Str: () => scalarToken({ type: "string" }),
  Enum: enumToken,
  Num: () => scalarToken({ type: "number" }),
  Union: unionToken,
  Index: () => scalarToken({ type: "index" }),
  Artifact: () => scalarToken({ type: "artifact" }),
  Dialog: Object.freeze({
    Cursor: () => scalarToken({ type: "dialogCursor" }),
  }),
  Omittable: omittableToken,
  Array: arrayToken,
  Tuple: tupleToken,
  Struct: structToken,
  SemanticText: () => scalarToken({ type: "semanticText" }),
});
