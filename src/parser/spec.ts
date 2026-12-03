import type * as acorn from "acorn";

import { isStructFieldName } from "../spec/struct.js";
import {
  isStructFieldSpec,
  isUnionMemberSpec,
  type ChannelSpec,
  type StructFieldSpec,
  type StructSpec,
} from "../types/spec.js";

/** Parses a bare spec constructor used in a channel signature or a value admission test. */
export function parseChannelSpec(
  expression: acorn.Expression | acorn.Pattern,
  owner: string,
): ChannelSpec {
  if (expression.type !== "CallExpression") {
    throw new Error(`${owner} must be a channel spec constructor`);
  }
  const callee = expression.callee;
  if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.object.name === "Dialog" &&
    callee.property.type === "Identifier"
  ) {
    if (callee.property.name !== "Cursor") {
      throw new Error(
        `${owner} unsupported Dialog channel spec: ${callee.property.name}`,
      );
    }
    if (expression.arguments.length !== 0) {
      throw new Error(`${owner} Dialog.Cursor() takes no arguments`);
    }
    return { type: "dialogCursor" };
  }
  if (callee.type !== "Identifier") {
    throw new Error(`${owner} must be a channel spec constructor`);
  }
  const name = callee.name;
  if (name === "Union") {
    if (expression.arguments.length !== 1) {
      throw new Error(`${owner} Union() channel spec takes one member array`);
    }
    const members = unionMemberCalls(expression.arguments[0], owner).map(
      (member, index) => {
        const spec = parseChannelSpec(member, `${owner} member ${index}`);
        if (!isUnionMemberSpec(spec)) {
          throw new Error(`${owner} Union members must be scalar specs`);
        }
        return spec;
      },
    );
    return { type: "union", members };
  }
  if (name === "Artifact") {
    if (expression.arguments.length !== 0) {
      throw new Error(`${owner} Artifact() channel spec takes no arguments`);
    }
    return { type: "artifact" };
  }
  if (name === "Struct") {
    return parseStructChannelSpec(expression, owner);
  }
  if (name === "Index") {
    if (expression.arguments.length !== 0) {
      throw new Error(`${owner} Index() takes no arguments`);
    }
    return { type: "index" };
  }
  if (name === "Bool") {
    if (expression.arguments.length !== 0) {
      throw new Error(`${owner} Bool() channel spec takes no configuration`);
    }
    return { type: "boolean" };
  }
  if (name === "Str") {
    if (expression.arguments.length !== 0) {
      throw new Error(`${owner} Str() channel spec takes no configuration`);
    }
    return { type: "string" };
  }
  if (name === "Num") {
    if (expression.arguments.length !== 0) {
      throw new Error(`${owner} Num() channel spec takes no configuration`);
    }
    return { type: "number" };
  }
  if (name === "Enum") {
    const arg = expression.arguments[0];
    if (
      expression.arguments.length !== 1 ||
      !arg ||
      arg.type !== "ArrayExpression"
    ) {
      throw new Error(
        `${owner} Enum() channel spec requires a single array literal`,
      );
    }
    const values = arg.elements.map((element) => {
      if (
        !element ||
        element.type !== "Literal" ||
        typeof element.value !== "string"
      ) {
        throw new Error(`${owner} Enum() channel spec requires string values`);
      }
      return element.value;
    });
    return { type: "enum", values };
  }
  if (name === "RangedInt") {
    throw new Error(
      `${owner} RangedInt() is observation shorthand, not a channel spec; use Num()`,
    );
  }
  if (name === "Array") {
    const arg = expression.arguments[0];
    if (
      expression.arguments.length !== 1 ||
      !arg ||
      arg.type === "SpreadElement"
    ) {
      throw new Error(
        `${owner} Array() channel spec takes one element constructor`,
      );
    }
    const element = parseChannelSpec(arg, `${owner} element`);
    if (element.type === "array") {
      throw new Error(`${owner} Array() channel spec cannot nest arrays`);
    }
    if (element.type === "index" || element.type === "dialogCursor") {
      throw new Error(
        `${owner} Array() element must be a scalar, Union, Artifact, or Struct channel spec`,
      );
    }
    return { type: "array", element };
  }
  throw new Error(`${owner} unsupported channel spec: ${name}`);
}

/**
 * Parses a `Struct({ ... })` channel spec. Fields use bare channel constructors
 * for scalars, unions, observable arrays, and nested structs.
 */
function parseStructChannelSpec(
  expression: acorn.CallExpression,
  owner: string,
): StructSpec {
  const fieldsArg = expression.arguments[0];
  if (
    expression.arguments.length !== 1 ||
    !fieldsArg ||
    fieldsArg.type !== "ObjectExpression"
  ) {
    throw new Error(`${owner} Struct() channel spec takes one field object`);
  }
  const fields: Record<string, StructFieldSpec> = {};
  for (const property of fieldsArg.properties) {
    if (
      property.type === "SpreadElement" ||
      property.computed ||
      property.kind !== "init" ||
      property.method
    ) {
      throw new Error(`${owner} Struct() fields must be named data properties`);
    }
    const name =
      property.key.type === "Identifier"
        ? property.key.name
        : property.key.type === "Literal" &&
            typeof property.key.value === "string"
          ? property.key.value
          : undefined;
    if (name === undefined || !isStructFieldName(name)) {
      throw new Error(
        `${owner} Struct() has an invalid field name ${JSON.stringify(name ?? "<computed>")}`,
      );
    }
    if (Object.hasOwn(fields, name)) {
      throw new Error(`${owner} Struct() repeats field ${name}`);
    }
    const field = parseChannelSpec(property.value, `${owner}.${name}`);
    if (!isStructFieldSpec(field)) {
      throw new Error(
        `${owner}.${name} must be a scalar, Union, observable array, or Struct`,
      );
    }
    fields[name] = field;
  }
  return { type: "struct", fields };
}

/** Requires at least two constructed alternatives, preserving authored order. */
export function unionMemberCalls(
  argument: acorn.Expression | acorn.SpreadElement | undefined,
  owner: string,
): acorn.CallExpression[] {
  if (argument?.type !== "ArrayExpression" || argument.elements.length < 2) {
    throw new Error(
      `Union ${owner} requires an array of at least two member constructors`,
    );
  }
  return argument.elements.map((member) => {
    if (member?.type !== "CallExpression") {
      throw new Error(
        `Union ${owner} members must be constructed scalar specs`,
      );
    }
    return member;
  });
}
