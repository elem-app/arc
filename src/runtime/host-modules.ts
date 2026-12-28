import {
  cloneParameterSpec,
  hostArcRefArgument,
  hostValueSpec,
  instantiateHostOperationSpec,
} from "../spec/host-operations.js";
import {
  admitHostArgument,
  type HostArgumentAdmission,
} from "../spec/resolution.js";
import { validateHostModuleSpec } from "../spec/validation.js";
import type { HostCall } from "../types/ir.js";
import { type HostModuleSpec, type HostOperationSpec } from "../types/spec.js";
import type { PayloadValue } from "../types/value.js";
import {
  boundReference,
  type ReferenceBindings,
} from "./reference-bindings.js";

/** Validates and privately clones a runtime's complete injected registry. */
export function cloneHostModuleRegistry(
  modules: ReadonlyMap<string, HostModuleSpec> | undefined,
): ReadonlyMap<string, HostModuleSpec> {
  if (modules === undefined) return new Map();
  if (!(modules instanceof Map)) {
    throw new Error(
      "INVALID_HOST_MODULE_SPEC: hostModules must be a ReadonlyMap",
    );
  }
  const result = new Map<string, HostModuleSpec>();
  for (const [name, spec] of modules) {
    if (typeof name !== "string" || name.length === 0) {
      throw new Error(
        "INVALID_HOST_MODULE_SPEC: host module names must be nonempty strings",
      );
    }
    const issue = validateHostModuleSpec(spec)[0];
    if (issue) {
      throw new Error(
        `INVALID_HOST_MODULE_SPEC: module ${JSON.stringify(name)} at ${issue.path}: ${issue.detail}`,
      );
    }
    result.set(name, cloneHostModuleSpec(spec));
  }
  return result;
}

function cloneHostModuleSpec(spec: HostModuleSpec): HostModuleSpec {
  return {
    kind: "namespace",
    members: Object.fromEntries(
      Object.entries(spec.members).map(([name, member]) => [
        name,
        member.kind === "namespace"
          ? cloneHostModuleSpec(member)
          : cloneOperation(member),
      ]),
    ),
  };
}

function cloneOperation(operation: HostOperationSpec): HostOperationSpec {
  return {
    kind: "operation",
    parameters: operation.parameters.map(cloneParameterSpec),
    ...(operation.returns
      ? {
          returns: cloneParameterSpec(operation.returns),
        }
      : {}),
  };
}

/** Look up the root selected by the registered call, independently of rendered values. */
export function boundArcRefArgument(
  call: HostCall,
  bindings: ReferenceBindings,
  index: number,
) {
  const expression = hostArcRefArgument(call, index);
  if (!expression) throw new Error("Missing registered ArcRef argument");
  const target = boundReference(bindings, expression);
  if (target.kind !== "arc") throw new Error("Expected a registered Arc root");
  return target;
}

/** Check both the selected root identity and values in emitted or restored arguments. */
export function admitBoundHostArgument(
  call: HostCall,
  operation: HostOperationSpec,
  bindings: ReferenceBindings,
  index: number,
  rendered: PayloadValue,
): HostArgumentAdmission {
  const path = `$[${index}]`;
  const resolved = instantiateHostOperationSpec(
    operation.parameters[index]!,
    (i) => boundArcRefArgument(call, bindings, i).node,
  );
  if (resolved.kind !== "resolved")
    throw new Error("Unresolved registered host parameter");
  if (resolved.spec.type === "arcRef") {
    if (boundArcRefArgument(call, bindings, index).ref === rendered)
      return { admitted: true };
    return {
      admitted: false,
      violation: {
        code: "invalid-host-argument",
        path,
        detail: "ArcRef argument differs from the registered root",
      },
    };
  }
  return admitHostArgument(
    call.arguments[index]!,
    rendered,
    hostValueSpec(resolved.spec),
    path,
  );
}
