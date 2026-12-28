import type { HostCallBrief } from "../types/host-interaction.js";
import type { ArcReferenceExpression, HostCall, Node } from "../types/ir.js";
import { isArcRef, type ArcRef } from "../types/runtime.js";
import {
  isStructFieldSpec,
  type ArgsOfSpec,
  type ChannelSpec,
  type HostFieldSpec,
  type HostModuleSpec,
  type HostNamespaceSpec,
  type HostOperationSpec,
  type HostParameterSpec,
  type HostValueSpec,
  type ReturnsOfSpec,
  type StructFieldSpec,
} from "../types/spec.js";
import { isStructFieldName } from "./struct.js";

type HostOperationPath = Pick<HostCall, "module" | "target" | "operation">;

export type HostOperationResolution =
  | { kind: "resolved"; operation: HostOperationSpec }
  | {
      kind: "unresolved";
      reason: "module" | "member" | "namespace";
      segment?: string;
    };

/** Resolve an operation declaration by path without inspecting its arguments. */
export function resolveHostOperation(
  modules: ReadonlyMap<string, HostModuleSpec>,
  call: HostOperationPath,
): HostOperationResolution {
  let current: HostNamespaceSpec | HostOperationSpec | undefined = modules.get(
    call.module,
  );
  if (!current) return { kind: "unresolved", reason: "module" };
  for (const segment of [...call.target, call.operation]) {
    if (current.kind !== "namespace") {
      return { kind: "unresolved", reason: "namespace", segment };
    }
    current = current.members[segment];
    if (!current) {
      return { kind: "unresolved", reason: "member", segment };
    }
  }
  return current.kind === "operation"
    ? { kind: "resolved", operation: current }
    : { kind: "unresolved", reason: "namespace" };
}

/** A concrete spec, an unbound reference, or a namespace that cannot form a record. */
export type HostOperationSpecInstantiation<T> =
  | { kind: "resolved"; spec: T }
  | { kind: "deferred"; parameter: number }
  | { kind: "invalid"; parameter: number; detail: string };

type ReferencedArcAt = (
  parameter: number,
) => Pick<Node, "signature"> | undefined;

/** Only a direct reference expression can supply an ArcRef parameter. */
export function hostArcRefArgument(
  call: HostCall,
  index: number,
): ArcReferenceExpression | undefined {
  const argument = call.arguments[index];
  return argument?.kind === "value" && argument.value.kind === "arcRef"
    ? argument.value
    : undefined;
}

/** Instantiate a declared host return spec for one call. */
export function instantiateHostOperationSpec(
  spec: ChannelSpec<ArgsOfSpec | ReturnsOfSpec>,
  referencedArcAt: ReferencedArcAt,
): HostOperationSpecInstantiation<ChannelSpec>;
/** Instantiate a host parameter spec, preserving reference constraints and optionality. */
export function instantiateHostOperationSpec(
  spec: HostParameterSpec<ArgsOfSpec | ReturnsOfSpec>,
  referencedArcAt: ReferencedArcAt,
): HostOperationSpecInstantiation<HostParameterSpec>;
export function instantiateHostOperationSpec(
  spec: HostParameterSpec<ArgsOfSpec | ReturnsOfSpec>,
  referencedArcAt: ReferencedArcAt,
): HostOperationSpecInstantiation<HostParameterSpec> {
  if (spec.type === "arcRef") return { kind: "resolved", spec };
  return field(spec);

  function field(
    input: HostFieldSpec<ArgsOfSpec | ReturnsOfSpec>,
  ): HostOperationSpecInstantiation<HostFieldSpec> {
    if (input.type !== "omittable") return value(input);
    const result = value(input.spec);
    return result.kind === "resolved"
      ? { kind: "resolved", spec: { type: "omittable", spec: result.spec } }
      : result;
  }

  function value(
    input: HostValueSpec<ArgsOfSpec | ReturnsOfSpec>,
  ): HostOperationSpecInstantiation<HostValueSpec> {
    switch (input.type) {
      case "argsOf":
      case "returnsOf": {
        const index = input.parameter;
        const root = referencedArcAt(index);
        if (!root) return { kind: "deferred", parameter: index };
        const namespace = input.type === "argsOf" ? "args" : "returns";
        const fields: [string, StructFieldSpec][] = [];
        for (const [key, channel] of Object.entries(
          root.signature?.[namespace] ?? {},
        )) {
          if (!isStructFieldName(key) || !isStructFieldSpec(channel))
            return {
              kind: "invalid",
              parameter: index,
              detail: `${namespace}[${JSON.stringify(key)}] cannot be a Struct field (${channel.type})`,
            };
          fields.push([key, channel]);
        }
        return {
          kind: "resolved",
          spec: { type: "struct", fields: Object.fromEntries(fields) },
        };
      }
      case "array": {
        const element = value(input.element);
        return element.kind === "resolved"
          ? { kind: "resolved", spec: { type: "array", element: element.spec } }
          : element;
      }
      case "tuple": {
        const elements = collect(input.elements.map(value));
        return elements.kind === "resolved"
          ? {
              kind: "resolved",
              spec: { type: "tuple", elements: elements.spec },
            }
          : elements;
      }
      case "struct": {
        const fields = collect(Object.values(input.fields).map(field));
        if (fields.kind !== "resolved") return fields;
        const names = Object.keys(input.fields);
        return {
          kind: "resolved",
          spec: {
            type: "struct",
            fields: Object.fromEntries(
              names.map((name, i) => [name, fields.spec[i]!]),
            ),
          },
        };
      }
      default:
        return { kind: "resolved", spec: input };
    }
  }
}

/** A known invalid sibling takes precedence over a missing import. */
function collect<T>(
  results: HostOperationSpecInstantiation<T>[],
): HostOperationSpecInstantiation<T[]> {
  const specs: T[] = [];
  let pending: HostOperationSpecInstantiation<never> | undefined;
  for (const result of results) {
    if (result.kind === "invalid") return result;
    if (result.kind === "deferred") pending ??= result;
    else specs.push(result.spec);
  }
  return pending ?? { kind: "resolved", spec: specs };
}

/** Return "uninstantiable" when the declaration or bindings cannot provide a concrete spec. */
export function instantiateHostOperationReturnSpec(
  modules: ReadonlyMap<string, HostModuleSpec>,
  call: HostOperationPath,
  referencedArcAt: ReferencedArcAt,
): ChannelSpec | "void" | "uninstantiable" {
  const resolution = resolveHostOperation(modules, call);
  if (resolution.kind === "unresolved") return "uninstantiable";
  const spec = resolution.operation.returns;
  if (!spec) return "void";
  const result = instantiateHostOperationSpec(spec, referencedArcAt);
  return result.kind === "resolved" ? result.spec : "uninstantiable";
}

/**
 * Instantiate the return spec of an issued host call using its canonical ArcRef
 * arguments. Supply the call, declarations and root resolver from the same snapshot.
 * Only a void operation returns undefined. Missing definitions, invalid reference
 * arguments and uninstantiable return specs throw with the operation path.
 */
export function hostCallReturnSpec(
  modules: ReadonlyMap<string, HostModuleSpec>,
  call: HostCallBrief,
  resolveArc: (ref: ArcRef) => Pick<Node, "signature"> | undefined,
): ChannelSpec | undefined {
  const path = [call.module, ...call.target, call.operation].join(".");
  const spec = instantiateHostOperationReturnSpec(modules, call, (index) => {
    const ref = call.arguments[index];
    if (typeof ref !== "string" || !isArcRef(ref))
      throw new Error(`Invalid ArcRef for ${path} at argument ${index}`);
    const arc = resolveArc(ref);
    if (!arc)
      throw new Error(`Missing Arc root for ${path} at argument ${index}`);
    return arc;
  });
  if (spec === "uninstantiable")
    throw new Error(`Uninstantiable return spec for ${path}`);
  return spec === "void" ? undefined : spec;
}

/** Returns the accepted argument-count range of a validated host operation. */
export function hostOperationArity(operation: HostOperationSpec): {
  min: number;
  max: number;
} {
  const firstOmittable = operation.parameters.findIndex(
    (parameter) => parameter.type === "omittable",
  );
  return {
    min: firstOmittable < 0 ? operation.parameters.length : firstOmittable,
    max: operation.parameters.length,
  };
}

/** Checks an argument count against a validated host operation. */
export function acceptsHostArgumentCount(
  operation: HostOperationSpec,
  count: number,
): boolean {
  const { min, max } = hostOperationArity(operation);
  return Number.isInteger(count) && count >= min && count <= max;
}

/** Returns the value guarantee enforced whenever this parameter is supplied. */
export function hostValueSpec(parameter: HostFieldSpec): HostValueSpec {
  return parameter.type === "omittable" ? parameter.spec : parameter;
}

type DeclaredParameter = HostOperationSpec["parameters"][number];

/** Copy a validated marker into independent ownership while preserving its exact type. */
export function cloneParameterSpec<T extends DeclaredParameter>(spec: T): T;
export function cloneParameterSpec(spec: DeclaredParameter): DeclaredParameter {
  switch (spec.type) {
    case "argsOf":
    case "returnsOf":
      return { type: spec.type, parameter: spec.parameter };
    case "union":
      return {
        type: "union",
        members: spec.members.map((member) => cloneParameterSpec(member)),
      };
    case "omittable":
      return { type: "omittable", spec: cloneParameterSpec(spec.spec) };
    case "enum":
      return { type: "enum", values: [...spec.values] };
    case "array":
      return { type: "array", element: cloneParameterSpec(spec.element) };
    case "tuple":
      return {
        type: "tuple",
        elements: spec.elements.map((element) => cloneParameterSpec(element)),
      };
    case "struct":
      return {
        type: "struct",
        fields: Object.fromEntries(
          Object.entries(spec.fields).map(([name, field]) => [
            name,
            cloneParameterSpec(field),
          ]),
        ),
      };
    default:
      return { type: spec.type };
  }
}
