/**
 * Element-id system: structural, SEG-scoped ids stamped from document shape.
 *
 * Covers id stability across SEG scopes and if-branches, stamper canonicality
 * (idempotence, verify-without-mutate, hand-built IR through `Runtime.add`),
 * inherited-deflectWhen owner qualification, and anonymous-copy refs
 * embedding `/`-bearing element ids.
 */
import { describe, expect, it } from "vitest";

import { parse, stampElementIds, validate } from "../src/parser/index.js";
import {
  Runtime,
  toArcRef,
  toArcRefParts,
  toNodeRef,
  toNodeRefParts,
} from "../src/runtime/index.js";
import {
  cloneValueExpression,
  instructionBatchSignature,
} from "../src/runtime/state.js";
import type {
  ArtifactConstructExpression,
  Document,
  ElementId,
  Statement,
} from "../src/types/index.js";
import {
  EMPTY_DIALOG,
  appliedInstructions,
  arc,
  ephemeralChild,
  progressBrief,
  progressTerminal,
  rootTraversal,
  startRun,
} from "./helpers.js";

function bodyIds(document: Document): (ElementId | undefined)[] {
  const ids: (ElementId | undefined)[] = [];
  const visit = (statement: Statement): void => {
    ids.push(statement.id);
    if (statement.kind === "if") {
      statement.consequent.forEach(visit);
      statement.alternate?.forEach(visit);
    }
    if (statement.kind === "label") statement.body.forEach(visit);
    if (statement.kind === "invoke") statement.body.forEach(visit);
  };
  document.roots[0]!.statements.forEach(visit);
  return ids;
}

function stripIds(value: unknown): void {
  if (Array.isArray(value)) {
    value.forEach(stripIds);
    return;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.kind === "string" && "id" in record) record.id = "";
    for (const entry of Object.values(record)) stripIds(entry);
  }
}

describe("Element ids", () => {
  it("dialog.scope distinguishes observation overrides in instruction hook signatures", () => {
    for (const target of ["a", "{a,b}"]) {
      const signature = (params: string) => {
        const node = parse(`"arc"; function Main() {
          let a = Bool();
          let b = Bool();
          $instructLoop("Review", {resolveWhen: () => {
            $observe(${target}, {hostParams: ${params}});
            return a;
          }});
        }`).roots[0]!;
        const action = node.statements[0];
        if (action?.kind !== "instruction")
          throw new Error("Expected instruction");
        return instructionBatchSignature(node, action);
      };
      const audit = signature('{role:"auditor", tool:"read"}');
      expect(audit).not.toBe(signature('{role:"writer", tool:"read"}'));
      expect(audit).toBe(signature('{tool:"read", role:"auditor"}'));
    }
  });

  it("expr.satisfies owns cloned references and specs and includes them in hook signatures", () => {
    const expression = (receiver: string, spec: string) => {
      const document = parse(`"arc"; function Main() {
        let row = Struct({ x: Str(), y: Str() });
        $instructLoop("work", { resolveWhen: () => { return row.${receiver}.satisfies(${spec}); } });
      }`);
      const node = document.roots[0]!;
      const action = node.statements[0];
      if (action?.kind !== "instruction")
        throw new Error("Expected instruction");
      const hook = action.resolveWhen?.[0];
      if (hook?.kind !== "return" || hook.value?.kind !== "satisfies")
        throw new Error("Expected satisfies hook");
      return {
        guard: hook.value,
        signature: instructionBatchSignature(node, action),
      };
    };
    const spec = 'Array(Enum(["a", "b"]))';
    const { guard, signature } = expression("x", spec);
    const clone = cloneValueExpression(guard);
    expect(clone).toEqual(guard);
    if (
      guard.receiver.kind !== "field" ||
      guard.spec.type !== "array" ||
      guard.spec.element.type !== "enum"
    )
      throw new Error("Expected field receiver and Array(Enum) spec");
    guard.receiver.path[0] = "changed";
    guard.spec.element.values[0] = "changed";
    expect(clone).toMatchObject({
      receiver: { path: ["x"] },
      spec: { element: { values: ["a", "b"] } },
    });
    expect(signature).not.toBe(expression("y", spec).signature);
    expect(signature).not.toBe(
      expression("x", 'Array(Enum(["b", "a"]))').signature,
    );
    expect(expression("x", "Struct({ a: Num(), b: Bool() })").signature).toBe(
      expression("x", "Struct({ b: Bool(), a: Num() })").signature,
    );
  });

  describe("expr.artifact-construction", () => {
    it("artifact.construct cloning preserves the path subtree", () => {
      const expression: ArtifactConstructExpression = {
        kind: "artifact",
        path: {
          kind: "template-string",
          parts: [
            { kind: "text", value: "docs/" },
            {
              kind: "expression",
              expression: { kind: "cell", name: "slug" },
            },
          ],
        },
      };

      const cloned = cloneValueExpression(expression);
      expect(cloned).toEqual(expression);
      expect(cloned).not.toBe(expression);
      if (
        cloned.kind !== "artifact" ||
        cloned.path.kind !== "template-string" ||
        expression.path.kind !== "template-string"
      ) {
        throw new Error("expected cloned Artifact template path");
      }
      expect(cloned.path).not.toBe(expression.path);
      expect(cloned.path.parts).not.toBe(expression.path.parts);
    });

    it("artifact.construct normalization distinguishes constructor paths", () => {
      const signature = (path: string): string => {
        const document = parse(`
"arc";
function Main() {
  let artifact = Artifact("initial.md");
  $instructLoop(\`work\`, {
    resolveWhen: () => {
      artifact.$set(Artifact(${JSON.stringify(path)}));
      return true;
    },
  });
}
`);
        const node = document.roots[0]!;
        const statement = node.statements[0]!;
        if (statement.kind !== "instruction") {
          throw new Error("expected instruction");
        }
        return instructionBatchSignature(node, statement);
      };

      expect(signature("a.md")).not.toBe(signature("b.md"));
      expect(signature("a.md")).toContain(
        '"path":{"kind":"literal","value":"a.md"}',
      );
    });
  });

  describe("elemid.stability", () => {
    it("editing one SEG leaves every other SEG's ids unchanged", () => {
      const base = parse(`
"arc";

function Main() {
  let ready = Bool();
  $observe(ready);
  if (ready == true) {
    $instruct(\`go\`);
  }
}
`);
      const withEffects = parse(`
"arc";

function Main() {
  let ready = Bool();
  this.effects = () => {
    ready.$set(false);
  };
  $observe(ready);
  if (ready == true) {
    $instruct(\`go\`);
  }
}
`);
      expect(bodyIds(withEffects)).toEqual(bodyIds(base));
      expect(bodyIds(base)).toEqual(["body/0", "body/1", "body/1c/0"]);
    });

    it("editing one if-branch leaves the other branch's ids unchanged", () => {
      const alternateIds = (document: Document): (ElementId | undefined)[] => {
        const branch = document.roots[0]!.statements[1];
        if (branch?.kind !== "if") throw new Error("expected if");
        return branch.alternate?.map((statement) => statement.id) ?? [];
      };
      const base = parse(`
"arc";

function Main() {
  let ready = Bool();
  $observe(ready);
  if (ready == true) {
    $instruct(\`go\`);
  } else {
    $instruct(\`hold\`);
    $instruct(\`wait\`);
  }
}
`);
      const grownConsequent = parse(`
"arc";

function Main() {
  let ready = Bool();
  $observe(ready);
  if (ready == true) {
    $instruct(\`first\`);
    $instruct(\`go\`);
  } else {
    $instruct(\`hold\`);
    $instruct(\`wait\`);
  }
}
`);
      expect(alternateIds(grownConsequent)).toEqual(alternateIds(base));
      expect(alternateIds(base)).toEqual(["body/1a/0", "body/1a/1"]);
    });
  });

  describe("elemid.stamper", () => {
    it("stamping is idempotent", () => {
      const document = parse(`
"arc";

function Main() {
  let ready = Bool();
  this.deflectWhen = \`\${user} wants to stop\`;
  $observe(ready);
  if (judge(\`ready to go\`)) {
    $instruct(\`go\`);
  }
}
`);
      const before = JSON.parse(JSON.stringify(document)) as Document;
      for (const root of document.roots) stampElementIds(root);
      expect(document).toEqual(before);
    });

    it("validate reports non-canonical ids without mutating its input", () => {
      const document = JSON.parse(
        JSON.stringify(
          parse(`
"arc";

function Main() {
  let ready = Bool();
  $observe(ready);
}
`),
        ),
      ) as Document;
      stripIds(document);

      const issues = validate(document);
      expect(issues.map((issue) => issue.code)).toContain("ELEMENT_ID");
      // Verification never repairs: the input keeps its unstamped ids.
      expect(document.roots[0]!.statements[0]!.id).toBe("");
    });

    it("Runtime.add stamps its clone, registering unstamped hand-built IR with owner-qualified inherited-hook briefs", () => {
      const document = JSON.parse(
        JSON.stringify(
          parse(`
"arc";

function Main() {
  this.deflectWhen = \`\${user} wants to stop\`;
  $instruct(\`one\`);
  $instruct(\`two\`);
}
`),
        ),
      ) as Document;
      // The JSON round-trip severed the shared inherited-hook aliasing;
      // stripping ids leaves each instruction a private unstamped copy.
      stripIds(document);

      const runtime = new Runtime()
        .add("elemid-handbuilt-arc", document)
        .init();
      const seeded = runtime.newTraversal(arc("elemid-handbuilt-arc", "Main"));
      seeded.phase = "entered";
      const brief = startRun(runtime, [seeded], EMPTY_DIALOG);

      // The caller's document was not stamped.
      expect(document.roots[0]!.statements[0]!.id).toBe("");
      // Inherited copies stamp under the static `deflectWhen/` scope, and each
      // serially exposed owner still qualifies its own brief identity.
      const firstId = brief.judgments[0]!.id;
      expect(firstId).toBe(
        "judge:[arc:elemid-handbuilt-arc:Main]:[node:elemid-handbuilt-arc:Main]:body/0/deflectWhen/0~0",
      );
      const next = progressBrief(runtime, brief, {
        move: "proceed",
        instructions: appliedInstructions(brief),
        judgments: { [firstId]: false },
      });
      expect(next.judgments.map((item) => item.id)).toEqual([
        "judge:[arc:elemid-handbuilt-arc:Main]:[node:elemid-handbuilt-arc:Main]:body/1/deflectWhen/0~0",
      ]);
    });
  });

  describe("elemid.copy-ref", () => {
    it("anonymous-copy refs round-trip element ids nested under if and invoke", () => {
      const document = parse(`
"arc";

function Main() {
  let go = Bool();
  invoke(() => {
    if (go != false) {
      $enter(newcopy(Child));
    }
  });

  function Child() {
    $instruct(\`inside copy\`);
  }
}
`);

      const runtime = new Runtime().add("elemid-copy-arc", document).init();
      const seeded = runtime.newTraversal(arc("elemid-copy-arc", "Main"));
      seeded.phase = "entered";
      const brief = startRun(runtime, [seeded], EMPTY_DIALOG);

      expect(brief.instructions.map((item) => item.text)).toEqual([
        "inside copy",
      ]);
      const child = ephemeralChild(
        rootTraversal(brief),
        "Main.Child#body/0/0c/0",
      );
      expect(child).toBeDefined();
      // The `/`-bearing segment survives the ref encoding round-trip.
      expect(toNodeRefParts(child!.ref).path).toEqual([
        "Main",
        "Child#body/0/0c/0",
      ]);

      const done = progressTerminal(runtime, brief, {
        move: "proceed",
        instructions: appliedInstructions(brief),
      });
      expect(rootTraversal(done).state).toBe("covered");
    });

    it("validate() reports a noncanonical newcopy statement id", () => {
      const document = parse(`
"arc";

function Main() {
  $enter(newcopy(Child));

  function Child() {
    $instruct(\`inside copy\`);
  }
}
`);
      expect(
        validate(document).some((issue) => issue.code === "ELEMENT_ID"),
      ).toBe(false);

      document.roots[0]!.statements[0]!.id = "body/wrong" as ElementId;
      expect(
        validate(document).some((issue) => issue.code === "ELEMENT_ID"),
      ).toBe(true);
    });
  });
});

it("doc.element-ids moves nested IDs with their enclosing statement", () => {
  const ids = (prefix: string) =>
    bodyIds(
      parse(`"arc"; function Main() {
    ${prefix} invoke(() => { $instruct("child"); });
  }`),
    );
  expect(ids("")).toEqual(["body/0", "body/0/0"]);
  expect(ids('$instruct("before");')).toEqual(["body/0", "body/1", "body/1/0"]);
});

it("doc.element-ids round-trips public Arc and node refs", () => {
  const source = "org:area/50%";
  const path = ["Main", "Child#body/0"];
  expect(toArcRefParts(toArcRef(source, "Main"))).toEqual({
    source,
    identifier: "Main",
  });
  expect(toNodeRefParts(toNodeRef(source, path))).toEqual({ source, path });
});
