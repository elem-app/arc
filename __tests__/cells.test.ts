/**
 * Behavior tests for the Cells area (`cell.*` entries in specs/testing.md).
 *
 * Ported from `parser.test.ts` and `runtime.test.ts` per the coverage manifest.
 * Every case feeds a deterministic Arc source string and injects semantic
 * results through reports, so there is no nondeterminism.
 */
import { parseExpressionAt } from "acorn";
import { describe, expect, it } from "vitest";

import { parseCellTarget } from "../src/parser/ast.js";
import { analyzeDocument, parse, validate } from "../src/parser/index.js";
import { createArtifactValue } from "../src/runtime/index.js";
import type {
  ArcTraversalSet,
  Dialog,
  ObservationReport,
  SetAction,
} from "../src/types/index.js";
import { nodeSegKey } from "../src/types/index.js";
import {
  actionProgress,
  actionTerminal,
  appliedInstructions,
  arc,
  EMPTY_DIALOG,
  progressBrief,
  progressTerminal,
  renderSemanticTextForTest,
  rootTraversal,
  TestRuntime as Runtime,
  singleObservations,
  startRun,
  startTerminal,
  startTrigger,
} from "./helpers.js";

describe("cells", () => {
  it("cell.dead-read merges batch assignments only after all members finish", () => {
    const reads = (body: string) =>
      analyzeDocument(
        parse(`"arc"; function Main() { let deadline = Str(); ${body} }`),
      ).lintIssues.filter((issue) => issue.code === "read-before-assignment");
    const observe = '$observeOrAsk(deadline, "What is the deadline?")';
    const finish = "$instruct(`Finish the proposal by ${deadline}.`)";
    expect(
      reads(`
        batch(
          $instruct("Prepare the outline.", { hostParams: { workerRole: "writer" } }),
          $instructLoop("Verify sources.", {
            hostParams: { workerRole: "researcher" },
            resolveWhen: "Are all sources verified?",
          }),
          ${observe},
        );
        ${finish};
      `),
    ).toEqual([]);
    expect(
      reads(`
        let topic = Str();
        batch(${observe}, $observe(topic, "What topic?"));
        $instruct(\`Write about \${topic} by \${deadline}.\`);
      `),
    ).toEqual([]);
    expect(reads(`batch(${observe}, ${finish});`)).toHaveLength(1);
    expect(reads(`batch(${finish}, ${observe});`)).toHaveLength(1);
  });

  it("fmt.analysis preserves boolean and semantic reads inside compound inputs", () => {
    const document = parse(
      '"arc"; function Main() { let flag = Bool(); let missing = Str(); let text = Str(); text.$set(fmt({ branch: flag ? "a" : "b", answer: judge(`question ${fmt(missing)}`) })); }',
    );
    const analysis = analyzeDocument(document);
    expect(analysis.lintIssues).toContainEqual(
      expect.objectContaining({ code: "bare-cell-boolean" }),
    );
    expect(
      analysis.lintIssues.filter(
        (issue) => issue.code === "read-without-assignment",
      ),
    ).toHaveLength(2);
    const ordered = analyzeDocument(
      parse(
        '"arc"; function Main() { let text = Str(); $instruct(`${fmt(text)}`); text.$set("later"); }',
      ),
    );
    expect(ordered.lintIssues).toContainEqual(
      expect.objectContaining({ code: "read-before-assignment" }),
    );
  });

  it("fmt.analysis sees reads and nested host IDs below nested formatting", () => {
    const document = parse(
      '"arc"; import API from "host:api"; function Main() { let flag = Bool(); let text = Str(); text.$set(fmt(fmt({ x: fmt(API.value()), y: API.value() }))); $instruct(`${fmt(fmt(flag))}`); }',
    );
    const analysis = analyzeDocument(document);
    expect(analysis.lintIssues).toContainEqual(
      expect.objectContaining({ code: "read-without-assignment" }),
    );
    expect(validate(document)).toEqual([]);
    const statement = document.roots[0]!.statements[0]!;
    expect(statement).toMatchObject({
      value: {
        value: {
          value: {
            fields: { x: { value: { id: "body/0~0" } }, y: { id: "body/0~1" } },
          },
        },
      },
    });
  });

  describe("cell.declaration-form", () => {
    it("accepts call-form declarations for every cell type", () => {
      const document = parse(`
"arc";
function Main() {
  let interest = Enum(["cold", "warm"]);
  let ready = Bool();
  let note = Str();
  let score = RangedInt(1, 10);
  let cursor = Dialog.Cursor();
  let log = Artifact("research-log.md");
  let n = Num();
  let items = Array(Num());
  let record = Struct({ ok: Bool() });
  let choice = Union([Num(), Str()]);
}
`);

      expect(
        document.roots[0]?.cells.map(({ name, type }) => ({ name, type })),
      ).toEqual([
        { name: "interest", type: "enum" },
        { name: "ready", type: "boolean" },
        { name: "note", type: "string" },
        { name: "score", type: "number" },
        { name: "cursor", type: "dialogCursor" },
        { name: "log", type: "artifact" },
        { name: "n", type: "number" },
        { name: "items", type: "array" },
        { name: "record", type: "struct" },
        { name: "choice", type: "union" },
      ]);
    });

    it("rejects new expressions in cell declarations", () => {
      expect(() =>
        parse(`
"arc";
function Main() {
  const value = new Bool();
}
`),
      ).toThrow(
        /Arc cell declarations do not support new; use Type\(\.\.\.\) instead/,
      );
    });

    it("rejects new when another declarator uses the call form", () => {
      expect(() =>
        parse(`
"arc";
function Main() {
  let ready = Bool(), other = new Bool();
}
`),
      ).toThrow(
        /Arc cell declarations do not support new; use Type\(\.\.\.\) instead/,
      );
    });

    it("rejects a non-cell declarator mixed with a cell declaration", () => {
      expect(() =>
        parse(`
"arc";
function Main() {
  let ready = Bool(), local = 1;
}
`),
      ).toThrow(
        "Node-body declarations must use supported Arc cell constructors",
      );
    });
  });

  describe("cell.enum", () => {
    it("uses ordinal Enum ordering and ordinary string inequality", () => {
      const document = parse(`
"arc";

function Main() {
  let interest = Enum(["cold", "warm", "hot"]);
  interest.$set("warm");
  if (interest <= "hot") {
    $instruct(\`within\`);
  }
  if (interest != "cold") {
    $instruct(\`not cold\`);
  }
  if (interest <= "cold") {
    $instruct(\`too low\`);
  }
}
`);
      const runtime = new Runtime().add("enum-le-ne-arc", document).init();
      const seeded = runtime.newTraversal(arc("enum-le-ne-arc", "Main"));
      seeded.phase = "entered";

      const brief = startRun(runtime, [seeded], EMPTY_DIALOG);

      expect(brief.instructions.map((item) => item.text)).toEqual(["within"]);
      const next = progressBrief(runtime, brief, {
        move: "proceed",
        instructions: appliedInstructions(brief),
      });
      expect(next.instructions.map((item) => item.text)).toEqual(["not cold"]);
    });

    it("compares enum values by ordinal position, not lexicographic order", () => {
      const document = parse(`
"arc";

import Memoir from "host:memoir";

function Main() {
  let interest = Enum(["cold", "lukewarm", "curious", "enthusiastic"]);
  let topic = Enum(["unknown", "metal"]);
  interest.observing = \`how interested is \${user}\`;

  this.effects = () => {
    $observe(interest);
    if (interest >= "curious") {
      topic.$set("metal");
    }
    if (topic == "metal") {
      Memoir.facts.$apply(\`\${user} is engaged\`);
    }
  };
}
`);

      const runtime = new Runtime().add("ordinal-arc", document).init();
      const seeded = runtime.newTraversal(arc("ordinal-arc", "Main"));
      seeded.phase = "entered";
      const brief = startRun(runtime, [seeded], {
        cursor: { user: 0, self: 0 },
        lastTurns: [{ role: "user", message: "kinda" }],
      });

      const lukewarmBrief = progressTerminal(runtime, brief, {
        move: "proceed",
        observations: {
          [brief.observations[0]!.id]: {
            status: "resolved",
            value: "lukewarm",
          },
        },
      });

      expect(rootTraversal(lukewarmBrief).cells.interest).toBe("lukewarm");
      expect(rootTraversal(lukewarmBrief).cells.topic).toBeUndefined();
      expect("hostCalls" in lukewarmBrief).toBe(false);

      const runtime2 = new Runtime().add("ordinal-arc", document).init();
      const seeded2 = runtime2.newTraversal(arc("ordinal-arc", "Main"));
      seeded2.phase = "entered";
      const brief2 = startRun(runtime2, [seeded2], {
        cursor: { user: 0, self: 0 },
        lastTurns: [{ role: "user", message: "very" }],
      });

      const curiousBrief = progressBrief(runtime2, brief2, {
        move: "proceed",
        observations: {
          [brief2.observations[0]!.id]: {
            status: "resolved",
            value: "curious",
          },
        },
      });

      expect(rootTraversal(curiousBrief).cells.interest).toBe("curious");
      expect(rootTraversal(curiousBrief).cells.topic).toBe("metal");
      expect(curiousBrief.hostCalls).toMatchObject([
        {
          module: "memoir",
          target: ["facts"],
          operation: "apply",
        },
      ]);
      expect(
        renderSemanticTextForTest(curiousBrief.hostCalls[0]!.arguments[0]!),
      ).toBe("user is engaged");
    });

    it("compares enum cells by declaration order, not lexicographic order", () => {
      const document = parse(`
"arc";

function Main() {
  let level = Enum(["cold", "warm", "hot"]);
  level.$set("hot");

  if (level >= "warm") {
    $instruct(\`above warm\`);  }
  if (level < "warm") {
    $instruct(\`below warm\`);  }
  if (level > "cold") {
    $instruct(\`above cold\`);  }
}
`);
      const runtime = new Runtime().add("enum-arc", document).init();
      const seeded = runtime.newTraversal(arc("enum-arc", "Main"));
      seeded.phase = "entered";
      const brief = startRun(runtime, [seeded], {
        cursor: { user: 0, self: 0 },
        lastTurns: [],
      });

      expect(brief.instructions.map((item) => item.text)).toEqual([
        "above warm",
      ]);
      const next = progressBrief(runtime, brief, {
        move: "proceed",
        instructions: appliedInstructions(brief),
      });
      expect(next.instructions.map((item) => item.text)).toEqual([
        "above cold",
      ]);
    });

    it("uses one proven Enum domain for another matching Enum producer", () => {
      const document = parse(`
"arc";
function Main() {
  let left = Enum(["z", "a"]);
  let right = Enum(["z", "a"]);
  let ordered = Bool();
  left.$set("a");
  right.$set("z");
  ordered.$set(left > right);
}
`);
      const runtime = new Runtime().add("enum-domain", document).init();
      const seeded = runtime.newTraversal(arc("enum-domain", "Main"));
      seeded.phase = "entered";

      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);
      expect(rootTraversal(brief).cells.ordered).toBe(true);
    });

    it("uses ordinary string equality across Enum domains and nonmember literals", () => {
      const document = parse(`
"arc";
function Main() {
  let left = Enum(["same", "left"]);
  let right = Enum(["same", "right"]);
  let domainsDiffer = Bool();
  let outsideMatches = Bool();
  left.$set("left");
  right.$set("right");
  domainsDiffer.$set(left != right);
  outsideMatches.$set(left == "outside");
}
`);
      const runtime = new Runtime().add("enum-equality", document).init();
      const seeded = runtime.newTraversal(arc("enum-equality", "Main"));
      seeded.phase = "entered";

      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);
      expect(rootTraversal(brief).cells.domainsDiffer).toBe(true);
      expect(rootTraversal(brief).cells.outsideMatches).toBe(false);
    });

    it.each([
      ["a nonmember literal", 'let value = Enum(["a"]); if (value <= "b") {}'],
      [
        "a Str site",
        'let value = Enum(["a"]); let text = Str(); if (value <= text) {}',
      ],
      [
        "a conflicting Enum domain",
        'let left = Enum(["a", "b"]); let right = Enum(["a", "c"]); if (left <= right) {}',
      ],
    ])("rejects Enum ordering against %s", (_case, body) => {
      expect(() =>
        parse(`
"arc";
function Main() {
  ${body}
}
`),
      ).toThrow(/COMPARISON_VALUE_TYPE/);
    });

    it("rejects an out-of-domain typed Enum host result before ordering", () => {
      const document = parse(`
"arc";
import Values from "host:values";
function Main() {
  let value = Enum(["cold", "warm"]);
  let ordered = Bool();
  value.$set("cold");
  ordered.$set(value <= Values.nextEnum());
}
`);
      const runtime = new Runtime().add("enum-dynamic-domain", document).init();
      const seeded = runtime.newTraversal(arc("enum-dynamic-domain", "Main"));
      seeded.phase = "entered";

      const first = startRun(runtime, [seeded], EMPTY_DIALOG);
      const retried = progressBrief(runtime, first, {
        move: "proceed",
        hostCalls: {
          [first.hostCalls[0]!.id]: { status: "resolved", value: "outside" },
        },
      });

      expect(rootTraversal(retried).phase).toBe("entered");
      expect(retried.hostCalls[0]?.id).toBe(first.hostCalls[0]!.id);
      expect(retried.issues).toContainEqual(
        expect.objectContaining({ reasonCode: "host-call-result-type" }),
      );
    });
  });

  describe("cell.enum-invalid", () => {
    it("returns invalid-item when $observe() values do not match the cell type", () => {
      const document = parse(`
"arc";

function Main() {
  let interest = Enum(["cold", "warm"]);
  interest.observing = \`how interested is \${user}\`;
  $observe(interest);
}
`);
      const runtime = new Runtime().add("observe-type-arc", document).init();
      const seeded = runtime.newTraversal(arc("observe-type-arc", "Main"));
      seeded.phase = "entered";
      const brief = startRun(runtime, [seeded], {
        cursor: { user: 0, self: 0 },
        lastTurns: [],
      });

      const nextBrief = progressBrief(runtime, brief, {
        move: "proceed",
        observations: {
          [brief.observations[0]!.id]: {
            status: "resolved",
            value: true,
          },
        },
      });

      expect(nextBrief.issues).toEqual([
        expect.objectContaining({
          kind: "invalid-item",
          briefId: brief.observations[0]!.id,
          reasonCode: "observation-enum",
        }),
      ]);
      expect(nextBrief.observations.map((item) => item.id)).toEqual([
        brief.observations[0]!.id,
      ]);
    });

    it("applies the valid subset while an out-of-values enum item re-yields", () => {
      const document = parse(`
"arc";

function Main() {
  let interest = Enum(["cold", "warm"]);
  interest.observing = \`how interested is \${user}\`;

  this.trigger = () => {
    $observe(interest);
    if (interest == "warm") {
      return true;
    }
    return false;
  };
}

function Other() {
  let topic = Str();
  topic.observing = \`what topic did \${user} mention\`;

  this.trigger = () => {
    $observe(topic);
    return false;
  };
}
`);
      const runtime = new Runtime().add("enum-subset-arc", document).init();
      const dialog: Dialog = {
        cursor: { user: 0, self: 0 },
        lastTurns: [{ role: "user", message: "metal is great" }],
      };
      const brief = startTrigger(runtime, dialog);
      expect(brief.observations).toHaveLength(2);
      const interestItem = singleObservations(brief).find(
        (item) => item.cell === "interest",
      );
      const topicItem = singleObservations(brief).find(
        (item) => item.cell === "topic",
      );

      const next = runtime.progressTrigger(brief, {
        observations: {
          [interestItem!.id]: { status: "resolved", value: "scorching" },
          [topicItem!.id]: { status: "resolved", value: "metal" },
        },
      });

      expect(next.issues).toEqual([
        expect.objectContaining({
          kind: "invalid-item",
          briefId: interestItem!.id,
          reasonCode: "observation-enum",
        }),
      ]);
      expect(next.matched).toBeUndefined();
      expect(next.observations.map((item) => item.id)).toEqual([
        interestItem!.id,
      ]);

      const resolved = runtime.progressTrigger(next, {
        observations: {
          [interestItem!.id]: { status: "resolved", value: "warm" },
        },
      });

      expect(resolved.matched).toEqual(arc("enum-subset-arc", "Main"));
      const matched = resolved.traversals.find(
        (t) => t.ref === resolved.matched,
      );
      expect(matched?.cells.interest).toBe("warm");
      const other = resolved.traversals.find(
        (t) => t.ref === arc("enum-subset-arc", "Other"),
      );
      expect(other?.cells.topic).toBe("metal");
    });
  });

  describe("cell.bool", () => {
    it("accepts observing config in cell declaration forms", () => {
      const document = parse(`
"arc";
function Main() {
  let ready = Bool({
    observing: \`is \${user} ready\`,
  });
  let note = Str({
    observing: \`what note did \${user} give\`,
  });
  let interest = Enum(["cold", "warm"], {
    observing: \`how interested is \${user}\`,
  });
  let skill = Num({
    observing: \`how skilled is \${user}\`,
  });
}
`);

      expect(document.roots[0]?.cells.map((item) => item.name)).toEqual([
        "ready",
        "note",
        "interest",
        "skill",
      ]);
      expect(
        document.roots[0]?.cells.map((item) =>
          item.type === "dialogCursor" ||
          item.type === "artifact" ||
          item.type === "array"
            ? undefined
            : item.observing,
        ),
      ).toEqual([
        expect.objectContaining({ kind: "template-string" }),
        expect.objectContaining({ kind: "template-string" }),
        expect.objectContaining({ kind: "template-string" }),
        expect.objectContaining({ kind: "template-string" }),
      ]);
    });
  });

  describe("cell.str", () => {
    it("parses Str as an observable string cell", () => {
      const document = parse(`
"arc";
function Main() {
  let note = Str();
  note.observing = \`what plain text should be stored\`;
  note.$set("hello");
}
`);

      expect(document.roots[0]?.cells).toEqual([
        {
          name: "note",
          type: "string",
          observing: expect.objectContaining({ kind: "template-string" }),
          loc: expect.any(Object),
        },
      ]);
      expect(document.roots[0]?.statements[0]).toMatchObject({
        kind: "set",
        target: ["note"],
        value: { kind: "literal", value: "hello" },
      });
    });

    it("stores arbitrary Str values from observation and set()", () => {
      const document = parse(`
"arc";

function Main() {
  let topic = Str({
    observing: \`what topic did \${user} mention\`,
  });
  let summary = Str();

  $observe(topic);
  summary.$set("plain free-form text");

  if (/metal/.test(topic)) {
    $instruct(\`topic matched\`);  }
}
`);
      const runtime = new Runtime().add("str-observe-arc", document).init();
      const seeded = runtime.newTraversal(arc("str-observe-arc", "Main"));
      seeded.phase = "entered";
      const brief = startRun(runtime, [seeded], {
        cursor: { user: 0, self: 0 },
        lastTurns: [],
      });

      expect(singleObservations(brief)[0]?.meta).toEqual({
        type: "string",
        values: undefined,
        min: undefined,
        max: undefined,
      });

      const nextBrief = progressBrief(runtime, brief, {
        move: "proceed",
        observations: {
          [brief.observations[0]!.id]: {
            status: "resolved",
            value: "black metal history",
          },
        },
      });

      expect(rootTraversal(nextBrief).cells.topic).toBe("black metal history");
      expect(rootTraversal(nextBrief).cells.summary).toBe(
        "plain free-form text",
      );
      expect(nextBrief.instructions.map((item) => item.text)).toEqual([
        "topic matched",
      ]);
    });

    it("returns invalid-item when Str observations resolve to non-strings", () => {
      const document = parse(`
"arc";

function Main() {
  let topic = Str({
    observing: \`what topic did \${user} mention\`,
  });
  $observe(topic);
}
`);
      const runtime = new Runtime()
        .add("str-observe-type-arc", document)
        .init();
      const seeded = runtime.newTraversal(arc("str-observe-type-arc", "Main"));
      seeded.phase = "entered";
      const brief = startRun(runtime, [seeded], {
        cursor: { user: 0, self: 0 },
        lastTurns: [],
      });

      const nextBrief = progressBrief(runtime, brief, {
        move: "proceed",
        observations: {
          [brief.observations[0]!.id]: {
            status: "resolved",
            value: 42,
          },
        },
      });

      expect(nextBrief.issues).toEqual([
        expect.objectContaining({
          kind: "invalid-item",
          briefId: brief.observations[0]!.id,
          reasonCode: "observation-type",
        }),
      ]);
      expect(nextBrief.observations.map((item) => item.id)).toEqual([
        brief.observations[0]!.id,
      ]);
    });
  });

  describe("cell.numeric-observation-spec", () => {
    it("compares finite Num values exactly", () => {
      const document = parse(`
"arc";

function Main() {
  let score = Num();
  score.$set(20);
  if (score >= 20) {
    $instruct(\`at max\`);
  }
  if (score > 20) {
    $instruct(\`beyond max\`);
  }
  if (score <= 1) {
    $instruct(\`at min\`);
  }
}
`);
      const runtime = new Runtime()
        .add("ranged-int-compare-arc", document)
        .init();
      const seeded = runtime.newTraversal(
        arc("ranged-int-compare-arc", "Main"),
      );
      seeded.phase = "entered";

      const brief = startRun(runtime, [seeded], EMPTY_DIALOG);

      expect(brief.instructions.map((item) => item.text)).toEqual(["at max"]);
      expect(rootTraversal(brief).cells.score).toBe(20);
    });

    it("carries RangedInt bounds in observation meta and rejects out-of-range values", () => {
      const document = parse(`
"arc";

function Main() {
  let score = RangedInt(1, 20, {
    observing: \`how skilled is \${user}\`,
  });
  $observe(score);
}
`);
      const runtime = new Runtime()
        .add("ranged-int-observe-arc", document)
        .init();
      const seeded = runtime.newTraversal(
        arc("ranged-int-observe-arc", "Main"),
      );
      seeded.phase = "entered";
      const brief = startRun(runtime, [seeded], EMPTY_DIALOG);

      expect(singleObservations(brief)[0]!.meta).toEqual({
        type: "rangedInt",
        min: 1,
        max: 20,
      });

      const rejected = progressBrief(runtime, brief, {
        move: "proceed",
        observations: {
          [brief.observations[0]!.id]: { status: "resolved", value: 42 },
        },
      });

      expect(rejected.issues).toEqual([
        expect.objectContaining({
          kind: "invalid-item",
          briefId: brief.observations[0]!.id,
          reasonCode: "observation-range",
        }),
      ]);
      expect(rejected.observations.map((item) => item.id)).toEqual([
        brief.observations[0]!.id,
      ]);
    });
  });

  describe("cell.ranged-int-bounds", () => {
    it("treats RangedInt bounds as observation constraints, not write constraints", () => {
      const document = parse(`
"arc";

function Main() {
  let score = RangedInt(0, 10);
  score.$set(11);
}
`);
      const runtime = new Runtime()
        .add("ranged-int-bounds-arc", document)
        .init();
      const seeded = runtime.newTraversal(arc("ranged-int-bounds-arc", "Main"));
      seeded.phase = "entered";

      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      expect(rootTraversal(brief).phase).toBe("completed");
      expect(rootTraversal(brief).cells.score).toBe(11);
      expect(brief.issues).toEqual([]);
    });
  });

  describe("cell.cursor", () => {
    it("rejects observing Dialog cursor cells", () => {
      expect(() =>
        parse(`
"arc";
function Main() {
  let startedAt = Dialog.Cursor();
  $observe(startedAt);
}
`),
      ).toThrow(/observe\(\) requires an observable cell: startedAt/);

      expect(() =>
        parse(`
"arc";
function Main() {
  let startedAt = Dialog.Cursor();
  $observeOrAsk(startedAt);
}
`),
      ).toThrow(/observeOrAsk\(\) requires an observable cell: startedAt/);
    });

    it("statically rejects non-cursor assignments to cursor cells", () => {
      expect(() =>
        parse(`
"arc";

function Main() {
  let startedAt = Dialog.Cursor();
  startedAt.$set(1);
}
`),
      ).toThrow(/CELL_VALUE_TYPE/);
    });

    it("snapshots Dialog.cursor and counts scoped turns locally", () => {
      const document = parse(`
"arc";

function Main() {
  let startedAt = Dialog.Cursor();
  this.hostParams = { consumer: { id: "reviewer" } };

  startedAt.$set(Dialog.cursor);

  $instructLoop(\`wait\`, {
    resolveWhen: () => {
      return Dialog.cursor.userTurnsSince(startedAt) >= 2 &&
        Dialog.cursor.selfTurnsSince(startedAt) >= 1 &&
        Dialog.cursor.totalTurnsSince(startedAt) >= 3;
    },
  });

}
`);

      const runtime = new Runtime().add("dialog-cursor-arc", document).init();
      const seeded = runtime.newTraversal(arc("dialog-cursor-arc", "Main"));
      seeded.phase = "entered";

      let currentDialog: Dialog = {
        cursor: { user: 0, self: 0 },
        lastTurns: [],
      };
      const first = startRun(runtime, [seeded], () => currentDialog);
      expect(first.hostCalls).toEqual([]);
      expect(first.instructions.map((item) => item.text)).toEqual(["wait"]);
      expect(rootTraversal(first).cells.startedAt).toEqual({
        user: 0,
        self: 0,
      });

      currentDialog = { cursor: { user: 2, self: 1 }, lastTurns: [] };
      const second = progressTerminal(runtime, first, { move: "proceed" });
      expect("hostCalls" in second).toBe(false);
      expect("instructions" in second).toBe(false);
      expect(rootTraversal(second).phase).toBe("completed");
    });
  });

  describe("cell.static-assignment-type", () => {
    it.each([
      [
        "number literal to Str",
        "let target = Str();",
        "target.$set(1);",
        "CELL_VALUE_TYPE",
      ],
      [
        "string literal to Num",
        "let target = Num();",
        'target.$set("x");',
        "CELL_VALUE_TYPE",
      ],
      [
        "number literal to Bool",
        "let target = Bool();",
        "target.$set(1);",
        "CELL_VALUE_TYPE",
      ],
      [
        "typed cell read",
        "let source = Num(); let target = Str();",
        "target.$set(source);",
        "CELL_VALUE_TYPE",
      ],
      [
        "numeric compound",
        "let target = Str();",
        "target.$set(1 + 2);",
        "CELL_VALUE_TYPE",
      ],
      [
        "boolean compound",
        "let target = Num();",
        "target.$set(true && false);",
        "CELL_VALUE_TYPE",
      ],
      [
        "value template to Artifact",
        'let target = Artifact("target.md");',
        "target.$set(`source.md`);",
        "ARTIFACT_VALUE_TYPE",
      ],
      [
        "string conditional to Num",
        "let target = Num();",
        'target.$set(true ? "left" : "right");',
        "CELL_VALUE_TYPE",
      ],
      [
        "Dialog cursor value to Str",
        "let target = Str();",
        "target.$set(Dialog.cursor);",
        "CELL_VALUE_TYPE",
      ],
      [
        "typed array element read",
        "let source = Array(Bool()); let target = Str();",
        "target.$set(source[0]);",
        "CELL_VALUE_TYPE",
      ],
      [
        "homogeneous boolean array literal",
        "let target = Array(Str());",
        "target.$set([true, false]);",
        "CELL_VALUE_TYPE",
      ],
      [
        "empty array literal to Str",
        "let target = Str();",
        "target.$set([]);",
        "CELL_VALUE_TYPE",
      ],
      [
        "empty array branch to Artifact",
        'let target = Artifact("target.md");',
        'target.$set(true ? [] : Artifact("source.md"));',
        "ARTIFACT_VALUE_TYPE",
      ],
      [
        "heterogeneous array literal",
        "let target = Array(Str());",
        'target.$set(["valid", false]);',
        "CELL_VALUE_TYPE",
      ],
      [
        "null literal",
        "let target = Str();",
        "target.$set(null);",
        "CELL_VALUE_TYPE",
      ],
      [
        "Artifact cell to Str",
        'let source = Artifact("source.md"); let target = Str();',
        "target.$set(source);",
        "CELL_VALUE_TYPE",
      ],
      [
        "Artifact constructor to Str",
        "let target = Str();",
        'target.$set(Artifact("source.md"));',
        "CELL_VALUE_TYPE",
      ],
      [
        "string to Artifact",
        'let target = Artifact("target.md");',
        'target.$set("source.md");',
        "ARTIFACT_VALUE_TYPE",
      ],
      [
        "cursor to Artifact",
        'let source = Dialog.Cursor(); let target = Artifact("target.md");',
        "target.$set(source);",
        "ARTIFACT_VALUE_TYPE",
      ],
      [
        "array to cursor",
        "let source = Array(Str()); let target = Dialog.Cursor();",
        "target.$set(source);",
        "CELL_VALUE_TYPE",
      ],
      [
        "incompatible arrays",
        "let source = Array(Bool()); let target = Array(Str());",
        "target.$set(source);",
        "CELL_VALUE_TYPE",
      ],
    ])(
      "statically rejects a known-incompatible $set source: %s",
      (_case, declarations, write, code) => {
        expect(() =>
          parse(`
"arc";
function Main() {
  ${declarations}
  ${write}
}
`),
        ).toThrow(new RegExp(code));
      },
    );

    it("accepts compatible scalar, exact, and recursively compatible array value families", () => {
      expect(() =>
        parse(`
"arc";
function Main() {
  let enumSource = Enum(["a"]);
  let stringTarget = Str();
  let numberSource = Num();
  let indexTarget = Num();
  let artifactTarget = Artifact("target.md");
  let cursorSource = Dialog.Cursor();
  let cursorTarget = Dialog.Cursor();
  let arraySource = Array(Enum(["a"]));
  let arrayTarget = Array(Enum(["a", "b"]));
  let booleanArrayTarget = Array(Bool());
  let emptyStringArrayTarget = Array(Str());
  let booleanElementTarget = Bool();
  let conditionalStringTarget = Str();
  stringTarget.$set(enumSource);
  stringTarget.$set(\`value template\`);
  indexTarget.$set(numberSource);
  artifactTarget.$set(Artifact("source.md"));
  cursorTarget.$set(cursorSource);
  arrayTarget.$set(arraySource);
  booleanArrayTarget.$set([true, false]);
  emptyStringArrayTarget.$set([]);
  booleanElementTarget.$set(booleanArrayTarget[0]);
  conditionalStringTarget.$set(true ? "literal" : enumSource);
}
`),
      ).not.toThrow();
    });

    it("rejects a conditional landing when any branch is incompatible", () => {
      expect(() =>
        parse(`
"arc";
function Main() {
  let target = Num();
  target.$set(true ? 1 : "incompatible");
}
`),
      ).toThrow(/CELL_VALUE_TYPE/);
    });

    it("rejects an invalid typed host result before a conditional landing", () => {
      const document = parse(`
"arc";
import Values from "host:values";
function Main() {
  let target = Num();
  target.$set(false ? 1 : Values.next());
}
`);
      const runtime = new Runtime()
        .add("conditional-dynamic-landing", document)
        .init();
      const seeded = runtime.newTraversal(
        arc("conditional-dynamic-landing", "Main"),
      );
      seeded.phase = "entered";

      const first = startRun(runtime, [seeded], EMPTY_DIALOG);
      const retried = progressBrief(runtime, first, {
        move: "proceed",
        hostCalls: {
          [first.hostCalls[0]!.id]: {
            status: "resolved",
            value: "incompatible",
          },
        },
      });

      expect(rootTraversal(retried).phase).toBe("entered");
      expect(retried.hostCalls[0]?.id).toBe(first.hostCalls[0]!.id);
      expect(retried.issues).toContainEqual(
        expect.objectContaining({
          reasonCode: "host-call-result-type",
        }),
      );
    });
  });

  describe("expr.artifact-construction", () => {
    it("artifact.construct validates public IR path shapes", () => {
      const base = parse(`
"arc";
function Main() {
  let artifact = Artifact("initial.md");
  artifact.$set(Artifact("next.md"));
}
`);
      const malformed = [
        { kind: "artifact" },
        { kind: "artifact", path: 42 },
        { kind: "artifact", path: "next.md" },
        { kind: "artifact", path: { kind: "unknown" } },
        { kind: "artifact", path: { kind: "literal", value: 42 } },
        { kind: "artifact", path: { kind: "literal", value: "" } },
        { kind: "artifact", path: { kind: "template-string", parts: {} } },
        {
          kind: "artifact",
          path: {
            kind: "template-string",
            parts: [{ kind: "text", value: 42 }],
          },
        },
        {
          kind: "artifact",
          path: {
            kind: "template-string",
            parts: [{ kind: "ref", name: "user" }],
          },
        },
        {
          kind: "artifact",
          path: {
            kind: "template-string",
            parts: [{ kind: "expression", expression: { kind: "unknown" } }],
          },
        },
      ];

      for (const value of malformed) {
        const document = JSON.parse(JSON.stringify(base)) as typeof base;
        const statement = document.roots[0]!.statements[0]!;
        if (statement.kind !== "set") throw new Error("expected set statement");
        statement.value = value as never;
        expect(validate(document).length).toBeGreaterThan(0);
      }

      const ordinaryTemplate = parse(`
"arc";
function Main() {
  let text = Str();
  text.$set(\`valid\`);
}
`);
      const ordinarySet = ordinaryTemplate.roots[0]!.statements[0]!;
      if (ordinarySet.kind !== "set") throw new Error("expected set statement");
      ordinarySet.value = {
        kind: "template-string",
        parts: {} as never,
      };
      expect(validate(ordinaryTemplate)).toContainEqual(
        expect.objectContaining({ code: "INVALID_EXPRESSION_STRATUM" }),
      );

      expect(validate(base)).toEqual([]);
    });
  });

  describe("cell.is-unset", () => {
    it("reads unset state reactively and treats falsey assigned values as defined", () => {
      const document = parse(`
"arc";

function Main() {
  let ready = Bool();
  let note = Str();
  let count = Num();
  let mark = Dialog.Cursor();

  if (
    ready.isUnset() &&
    note.isUnset() &&
    count.isUnset() &&
    mark.isUnset()
  ) {
    $instruct(\`unset\`);
  }

  ready.$set(false);
  note.$set("");
  count.$set(0);
  mark.$set(Dialog.cursor);

  if (
    !ready.isUnset() &&
    !note.isUnset() &&
    !count.isUnset() &&
    !mark.isUnset()
  ) {
    $instruct(\`defined\`);
  }
}
`);

      expect(document.roots[0]?.statements[0]).toMatchObject({
        kind: "if",
        test: { kind: "logical" },
      });
      const readSet = analyzeDocument(document)
        .rewalkPlan.bySeg.get(document.roots[0]!)
        ?.get(nodeSegKey("body"));
      expect(readSet?.cells).toEqual(
        expect.arrayContaining(["ready", "note", "count", "mark"]),
      );

      const runtime = new Runtime().add("is-unset-arc", document).init();
      const seeded = runtime.newTraversal(arc("is-unset-arc", "Main"));
      seeded.phase = "entered";

      const first = startRun(runtime, [seeded], EMPTY_DIALOG);
      expect(first.instructions.map((item) => item.text)).toEqual(["unset"]);

      const second = progressBrief(runtime, first, {
        move: "proceed",
        instructions: appliedInstructions(first),
      });
      expect(second.instructions.map((item) => item.text)).toEqual(["defined"]);
      expect(rootTraversal(second).cells).toMatchObject({
        ready: false,
        note: "",
        count: 0,
        mark: { user: 0, self: 0 },
      });
    });

    it("distinguishes an unknown observation from an observed value", () => {
      const document = parse(`
"arc";

function Main() {
  let topic = Str({
    observing: \`what topic did \${user} mention\`,
  });

  $observe(topic);
  if (topic.isUnset()) {
    $instruct(\`unset\`);
  } else {
    $instruct(\`observed\`);
  }
}
`);

      const run = (name: string) => {
        const runtime = new Runtime().add(name, document).init();
        const seeded = runtime.newTraversal(arc(name, "Main"));
        seeded.phase = "entered";
        return { runtime, first: startRun(runtime, [seeded], EMPTY_DIALOG) };
      };

      const unknown = run("is-unset-unknown-arc");
      const afterUnknown = progressBrief(unknown.runtime, unknown.first, {
        move: "proceed",
        observations: {
          [unknown.first.observations[0]!.id]: { status: "unknown" },
        },
      });
      expect(afterUnknown.instructions.map((item) => item.text)).toEqual([
        "unset",
      ]);

      const observed = run("is-unset-observed-arc");
      const afterObserved = progressBrief(observed.runtime, observed.first, {
        move: "proceed",
        observations: {
          [observed.first.observations[0]!.id]: {
            status: "resolved",
            value: "metal",
          },
        },
      });
      expect(afterObserved.instructions.map((item) => item.text)).toEqual([
        "observed",
      ]);
    });

    it("rejects arguments and unknown cells while Artifact cells expose isUnset", () => {
      expect(() =>
        parse(`
"arc";
function Main() {
  let ready = Bool();
  if (ready.isUnset(true)) {}
}
`),
      ).toThrow(/does not accept arguments/);

      expect(() =>
        parse(`
"arc";
function Main() {
  if (missing.isUnset()) {}
}
`),
      ).toThrow(/Unknown cell: missing/);

      expect(() =>
        parse(`
"arc";
function Main() {
  let report = Artifact("report.md");
  if (report.isUnset()) {}
}
`),
      ).not.toThrow();
    });
  });

  describe("cell.artifact", () => {
    it("parses an Artifact cell with a path initializer", () => {
      const document = parse(`
"arc";
function Main() {
  let note = Artifact("research-log.md");
  $instruct(\`Update \${note}.\`);}
`);

      expect(document.roots[0]?.cells).toEqual([
        {
          name: "note",
          type: "artifact",
          initializer: {
            kind: "artifact",
            path: { kind: "literal", value: "research-log.md" },
          },
          loc: expect.any(Object),
        },
      ]);
    });

    it("artifact.cell uninitialized declaration starts unset and accepts a later Artifact value", () => {
      const document = parse(`
"arc";
function Main() {
  let note = Artifact();
  let initiallyUnset = Bool();
  initiallyUnset.$set(note.isUnset());
  note.$set(Artifact("assigned.md"));
  if (initiallyUnset && !note.isUnset()) {
    $instruct(\`assigned\`);
  }
}
`);
      expect(document.roots[0]?.cells[0]).toEqual({
        name: "note",
        type: "artifact",
        loc: expect.any(Object),
      });

      const runtime = new Runtime()
        .add("unset-artifact-declaration", document)
        .init();
      const brief = actionProgress(
        runtime.enterArc(
          arc("unset-artifact-declaration", "Main"),
          () => EMPTY_DIALOG,
        ),
      );
      expect(rootTraversal(brief).cells).toMatchObject({
        initiallyUnset: true,
        note: createArtifactValue("assigned.md"),
      });
      expect(brief.instructions.map((item) => item.text)).toEqual(["assigned"]);
    });

    it("artifact.cell validates optional public initializer shapes", () => {
      const document = parse(`
"arc";
function Main() {
  let note = Artifact("note.md");
}
`);
      expect(validate(document)).toEqual([]);

      const malformed = JSON.parse(JSON.stringify(document)) as typeof document;
      const cell = malformed.roots[0]!.cells[0]!;
      if (cell.type !== "artifact") throw new Error("expected Artifact cell");
      cell.initializer = 42 as never;
      expect(validate(malformed)).toContainEqual(
        expect.objectContaining({ code: "INVALID_ARTIFACT_CELL_SPEC" }),
      );

      const legacy = parse(`
"arc";
function Main() {
  let note = Artifact();
}
`);
      Object.assign(legacy.roots[0]!.cells[0]!, { path: "note.md" });
      expect(validate(legacy)).toContainEqual(
        expect.objectContaining({ code: "INVALID_ARTIFACT_CELL_SPEC" }),
      );
    });

    it("rejects artifacts in boolean positions and non-Artifact assignments", () => {
      expect(() =>
        parse(`
"arc";
function Bad() {
  let note = Artifact("research-log.md");
  if (note) {
    $instruct(\`bad\`);  }
}
`),
      ).toThrow(/NON_BOOLEAN_CONDITION/);

      expect(() =>
        parse(`
"arc";
function Bad() {
  let note = Artifact("research-log.md");
  note.$set("bad");
}
`),
      ).toThrow(/ARTIFACT_VALUE_TYPE/);
    });

    it("rejects artifacts inside activation triggers", () => {
      expect(() =>
        parse(`
"arc";
function Bad() {
  let note = Artifact("research-log.md");
  this.trigger = () => {
    return judge(\`should use \${note}\`);
  };
  $instruct(\`ok\`);}
`),
      ).toThrow(/ARTIFACT_IN_TRIGGER/);
    });

    it.each(["observe", "observeOrAsk"])(
      "retries an invalid Artifact report through $%s and renders the corrected path",
      (method) => {
        const document = parse(`"arc"; function Main() {
        let directory = Artifact("./reports/q3.md", { observing: "Which directory?" });
        $${method}(directory);
        $instruct(\`List \${directory}\`);
      }`);
        const runtime = new Runtime()
          .add("observed-directory", document)
          .init();
        const first = actionProgress(
          runtime.enterArc(
            arc("observed-directory", "Main"),
            () => EMPTY_DIALOG,
          ),
        );
        const item = singleObservations(first)[0]!;
        expect(item).toMatchObject({
          question: "Which directory?",
          meta: { type: "artifact" },
          currentValue: { $path: "./reports/q3.md" },
        });
        let pending = first;
        for (const value of [
          "bad",
          { $path: ".", extra: true },
          { $path: "" },
          { $path: "/absolute" },
          { $path: "../outside" },
        ]) {
          pending = progressBrief(runtime, pending, {
            move: "proceed",
            observations: { [item.id]: { status: "resolved", value } },
          });
          expect(pending.issues).toContainEqual(
            expect.objectContaining({
              kind: "invalid-item",
              briefId: item.id,
              reasonCode: "observation-type",
            }),
          );
          expect(singleObservations(pending)[0]).toMatchObject({
            id: item.id,
            currentValue: { $path: "./reports/q3.md" },
          });
        }
        const done = progressBrief(runtime, pending, {
          move: "proceed",
          observations: {
            [item.id]: { status: "resolved", value: { $path: "." } },
          },
        });
        expect(rootTraversal(done).cells.directory).toEqual({ $path: "." });
        expect(done.instructions[0]?.text).toContainEqual({
          kind: "artifact",
          path: ".",
        });
      },
    );

    it("observes configured Artifact fields and array elements in a complete record", () => {
      const doc = parse(`"arc"; function Main() {
        let record = Struct({ path: Artifact({ observing: "Which path?" }), copies: Array(Artifact({ observing: "Which copies?" })) });
        $observe(record, "Which record?");
        $instruct(\`Selected \${record.path}\`);
      }`);
      const runtime = new Runtime()
        .add("artifact-record", JSON.parse(JSON.stringify(doc)))
        .init();
      const first = actionProgress(
        runtime.enterArc(arc("artifact-record", "Main"), () => EMPTY_DIALOG),
      );
      const item = singleObservations(first)[0]!;
      expect(item).toMatchObject({
        question: "Which record?",
        meta: {
          type: "struct",
          fields: {
            path: { question: "Which path?", meta: { type: "artifact" } },
            copies: {
              question: "Which copies?",
              meta: { type: "array", element: { type: "artifact" } },
            },
          },
        },
      });
      const next = progressBrief(runtime, first, {
        move: "proceed",
        observations: {
          [item.id]: {
            status: "resolved",
            value: { path: { $path: "." }, copies: [{ $path: "./a" }] },
          },
        },
      });
      expect(next.instructions[0]?.text).toContainEqual({
        kind: "artifact",
        path: ".",
      });
    });

    it("validates the inherited questions actually emitted by trigger observations", () => {
      const source = (statement: string) => `"arc"; function Main() {
        let file = Artifact({ observing: "Which file?" });
        let ready = Bool({ observing: \`Reviewed \${file}?\` });
        let records = Array(Struct({ nested: Struct({ ready: Bool({ observing: \`Reviewed \${file}?\` }) }) }));
        this.trigger = () => { ${statement} return true; };
        $observe(ready);
      }`;
      for (const statement of [
        "$observe(ready);",
        "$observe({ ready, file });",
        '$observe(records, "Which records?");',
      ]) {
        expect(() => parse(source(statement))).toThrow(/ARTIFACT_IN_TRIGGER/);
      }
      const doc = parse(
        source('$observe(file); $observe(ready, "Reviewed?");'),
      );
      const raw = JSON.parse(JSON.stringify(doc)) as typeof doc;
      const observation = raw.roots[0]!.trigger![1]!;
      if (observation.kind !== "observe")
        throw new Error("expected observation");
      delete observation.question;
      expect(validate(raw)).toContainEqual(
        expect.objectContaining({ code: "ARTIFACT_IN_TRIGGER" }),
      );
    });

    it("preserves entity and artifact references in host-facing semantic text", () => {
      const instructionDocument = parse(`
"arc";

function Main() {
  let note = Artifact("research-log.md");
  let topic = Enum(["pricing", "support"]);
  topic.$set("pricing");
  $instruct(\`Tell \${user} to update \${note} with \${topic}.\`);
}
`);
      const instructionRuntime = new Runtime()
        .add("semantic-text-instruction-arc", instructionDocument)
        .init();
      const instructionTraversal = instructionRuntime.newTraversal(
        arc("semantic-text-instruction-arc", "Main"),
      );
      instructionTraversal.phase = "entered";
      const instructionBrief = startRun(
        instructionRuntime,
        [instructionTraversal],
        EMPTY_DIALOG,
      );
      expect(instructionBrief.instructions[0]?.text).toEqual([
        { kind: "text", value: "Tell " },
        { kind: "entity", name: "user" },
        { kind: "text", value: " to update " },
        { kind: "artifact", path: "research-log.md" },
        { kind: "text", value: " with pricing." },
      ]);

      const observationDocument = parse(`
"arc";

function Main() {
  let ready = Bool();
  let note = Artifact("research-log.md");
  $observe(ready, \`Is \${user} ready after reading \${note}?\`);
}
`);
      const observationRuntime = new Runtime()
        .add("semantic-text-observation-arc", observationDocument)
        .init();
      const observationTraversal = observationRuntime.newTraversal(
        arc("semantic-text-observation-arc", "Main"),
      );
      observationTraversal.phase = "entered";
      const observationBrief = startRun(
        observationRuntime,
        [observationTraversal],
        EMPTY_DIALOG,
      );
      expect(singleObservations(observationBrief)[0]?.question).toEqual([
        { kind: "text", value: "Is " },
        { kind: "entity", name: "user" },
        { kind: "text", value: " ready after reading " },
        { kind: "artifact", path: "research-log.md" },
        { kind: "text", value: "?" },
      ]);

      const judgmentDocument = parse(`
"arc";

function Main() {
  let note = Artifact("research-log.md");
  if (judge(\`Should \${self} use \${note}?\`)) {
    $instruct(\`Proceed.\`);  }
}
`);
      const judgmentRuntime = new Runtime()
        .add("semantic-text-judgment-arc", judgmentDocument)
        .init();
      const judgmentTraversal = judgmentRuntime.newTraversal(
        arc("semantic-text-judgment-arc", "Main"),
      );
      judgmentTraversal.phase = "entered";
      const judgmentBrief = startRun(
        judgmentRuntime,
        [judgmentTraversal],
        EMPTY_DIALOG,
      );
      expect(judgmentBrief.judgments[0]?.question).toEqual([
        { kind: "text", value: "Should " },
        { kind: "entity", name: "self" },
        { kind: "text", value: " use " },
        { kind: "artifact", path: "research-log.md" },
        { kind: "text", value: "?" },
      ]);
    });

    it("artifact.cell.set replaces the initialized value and isUnset observes stored state", () => {
      const runtime = new Runtime()
        .add(
          "artifact-cell-set",
          parse(`
"arc";
function Main(args = { input: Artifact() }) {
  let note = Artifact("initial.md");
  note.$set(args.input);
  if (!note.isUnset()) {
    $instruct(\`Use \${note}\`);
  }
}
`),
        )
        .init();
      const brief = actionProgress(
        runtime.enterArc(arc("artifact-cell-set", "Main"), () => EMPTY_DIALOG, {
          args: {
            input: { $path: "assigned.md" },
          },
        }),
      );

      expect(rootTraversal(brief).cells.note).toEqual({ $path: "assigned.md" });
      expect(brief.instructions[0]?.text).toEqual([
        { kind: "text", value: "Use " },
        { kind: "artifact", path: "assigned.md" },
      ]);
    });

    it("artifact.semantic-expression projects an Artifact-valued conditional", () => {
      const runtime = new Runtime()
        .add(
          "artifact-conditional-semantic",
          parse(`
"arc";
function Main() {
  let useFirst = Bool();
  let first = Artifact("first.md");
  let second = Artifact("second.md");
  useFirst.$set(false);
  $instruct(\`Use \${useFirst ? first : second}\`);
}
`),
        )
        .init();
      const brief = actionProgress(
        runtime.enterArc(
          arc("artifact-conditional-semantic", "Main"),
          () => EMPTY_DIALOG,
        ),
      );

      expect(brief.instructions[0]?.text).toEqual([
        { kind: "text", value: "Use " },
        { kind: "artifact", path: "second.md" },
      ]);
    });

    it("artifact.value-template projects local, channel, and conditional values to ordinary strings", () => {
      const runtime = new Runtime()
        .add(
          "artifact-value-template",
          parse(`
"arc";
function Main(args = { input: Artifact() }) {
  let local = Artifact("source/input.md");
  let fallback = Artifact("fallback.md");
  let chooseFallback = Bool();
  let exact = Str();
  let composed = Str();
  let selected = Str();
  let matches = Bool();

  chooseFallback.$set(false);
  exact.$set(\`\${local}\`);
  composed.$set(\`prefix/\${args.input}/suffix\`);
  selected.$set(\`\${chooseFallback ? fallback : args.input}\`);
  matches.$set(
    exact == "source/input.md" &&
      /incoming/.test(composed) &&
      selected == "incoming/data.md"
  );
  if (matches) {
    $instruct(\`projected\`);
  }
}
`),
        )
        .init();

      const brief = actionProgress(
        runtime.enterArc(
          arc("artifact-value-template", "Main"),
          () => EMPTY_DIALOG,
          {
            args: { input: createArtifactValue("incoming/data.md") },
          },
        ),
      );

      expect(rootTraversal(brief).cells).toMatchObject({
        exact: "source/input.md",
        composed: "prefix/incoming/data.md/suffix",
        selected: "incoming/data.md",
        matches: true,
      });
      expect(brief.instructions.map((item) => item.text)).toEqual([
        "projected",
      ]);
    });

    it("artifact.equality compares logical paths without coercion", () => {
      const runtime = new Runtime()
        .add(
          "artifact-equality",
          parse(`
"arc";
function Main(args = { same: Artifact(), different: Artifact() }) {
  let local = Artifact("same.md");
  let equal = Bool();
  let unequal = Bool();
  let unset = Artifact("unset.md");
  let unsetEqual = Bool();
  let unsetUnequal = Bool();

  unset.$unset();
  equal.$set(local == args.same);
  unequal.$set(local != args.different);
  unsetEqual.$set(unset == local);
  unsetUnequal.$set(unset != local);
}
`),
        )
        .init();

      const brief = actionTerminal(
        runtime.enterArc(arc("artifact-equality", "Main"), () => EMPTY_DIALOG, {
          args: {
            same: createArtifactValue("same.md"),
            different: createArtifactValue("different.md"),
          },
        }),
      );
      expect(rootTraversal(brief).cells).toMatchObject({
        equal: true,
        unequal: true,
        unsetEqual: false,
        unsetUnequal: true,
      });
    });

    it("artifact.equality keeps Artifacts distinct from path strings and path records", () => {
      const runtime = new Runtime()
        .add(
          "artifact-cross-type-equality",
          parse(`
"arc";
function Main() {
  let note = Artifact("same.md");
  let text = Str();
  let record = Struct({ path: Str() });
  let notes = Array(Artifact());
  let records = Array(Struct({ path: Str() }));
  let noNotes = Array(Artifact());
  let noRecords = Array(Struct({ path: Str() }));
  let againstText = Bool();
  let againstRecord = Bool();
  let againstLiteral = Bool();
  let againstRecords = Bool();
  let againstNoRecords = Bool();

  text.$set("same.md");
  record.$set({ path: "same.md" });
  notes.$set([note]);
  records.$set([{ path: "same.md" }]);
  noNotes.$set([]);
  noRecords.$set([]);
  againstText.$set(note == text);
  againstRecord.$set(note == record);
  againstLiteral.$set(note != { path: "same.md" });
  againstRecords.$set(notes == records);
  againstNoRecords.$set(noNotes == noRecords);
}
`),
        )
        .init();

      const brief = actionTerminal(
        runtime.enterArc(
          arc("artifact-cross-type-equality", "Main"),
          () => EMPTY_DIALOG,
        ),
      );
      expect(rootTraversal(brief).cells).toMatchObject({
        againstText: false,
        againstRecord: false,
        againstLiteral: true,
        againstRecords: false,
        againstNoRecords: true,
      });
    });

    it("artifact.direct-operations reject ordering, arithmetic, regex, and property access", () => {
      expect(() =>
        parse(`
"arc";
function Main() {
  let note = Artifact("note.md");
  if (note < note) {}
}
`),
      ).toThrow(/INVALID_ARTIFACT_OPERATION/);
      expect(() =>
        parse(`
"arc";
function Main() {
  let note = Artifact("note.md");
  if (/note/.test(note)) {}
}
`),
      ).toThrow(/INVALID_ARTIFACT_OPERATION/);
      expect(() =>
        parse(`
"arc";
function Main() {
  let note = Artifact("note.md");
  let count = Num();
  count.$set(note + 1);
}
`),
      ).toThrow(/NON_NUMERIC_ARITHMETIC_OPERAND/);
      expect(() =>
        parse(`
"arc";
function Main() {
  let note = Artifact("note.md");
  $instruct(\`\${note.path}\`);
}
`),
      ).toThrow(/Unsupported value expression: MemberExpression/);
    });

    it("artifact.cell.unset survives reconstruction and template interpolation rejects the unset value", () => {
      const source = `
"arc";
function Main() {
  let note = Artifact("initial.md");
  note.$unset();
  if (note.isUnset()) {
    $instruct(\`unset state\`);
  }
  $instruct(\`Use \${note}\`);
}
`;
      const firstRuntime = new Runtime()
        .add("artifact-cell-unset", parse(source))
        .init();
      const first = actionProgress(
        firstRuntime.enterArc(
          arc("artifact-cell-unset", "Main"),
          () => EMPTY_DIALOG,
        ),
      );
      expect(first.instructions.map((item) => item.text)).toEqual([
        "unset state",
      ]);
      expect(rootTraversal(first).cells.note).toBeUndefined();

      const secondRuntime = new Runtime()
        .add("artifact-cell-unset", parse(source))
        .init();
      const restored = actionProgress(
        secondRuntime.start(
          JSON.parse(JSON.stringify(first.traversals)) as ArcTraversalSet,
          () => EMPTY_DIALOG,
        ),
      );
      const terminal = actionTerminal(
        secondRuntime.progress(restored, {
          move: "proceed",
          instructions: appliedInstructions(restored),
        }),
      );

      expect(terminal.outcome).toBe("poisoned");
      expect(terminal.issues[0]).toMatchObject({
        reasonCode: "invalid-template-interpolation",
      });
    });
  });

  describe("cell.artifact-template", () => {
    it("parses Artifact path templates as value expressions", () => {
      const document = parse(`
"arc";
function Main() {
  let slug = Str();
  let note = Artifact(\`\${slug}.md\`);
}
`);

      expect(document.roots[0]?.cells).toEqual([
        {
          name: "slug",
          type: "string",
          loc: expect.any(Object),
        },
        {
          name: "note",
          type: "artifact",
          initializer: {
            kind: "artifact",
            path: {
              kind: "template-string",
              parts: [
                {
                  kind: "expression",
                  expression: { kind: "cell", name: "slug" },
                },
                { kind: "text", value: ".md" },
              ],
            },
          },
          loc: expect.any(Object),
        },
      ]);
    });

    it("rejects invalid artifact paths", () => {
      for (const path of ["", "/absolute.md", "..", "x/../y.md"]) {
        expect(() =>
          parse(`
"arc";
function Bad() {
  let note = Artifact("${path}");
}
`),
        ).toThrow(/Artifact note path/);
      }
    });

    it("rejects semantic-only interpolation in Artifact path templates", () => {
      expect(() =>
        parse(`
"arc";
function Bad() {
  let note = Artifact(\`\${user}.md\`);
}
`),
      ).toThrow(/semantic-only interpolation in value position/);
    });

    it("rejects briefable interpolation in Artifact path templates", () => {
      expect(() =>
        parse(`
"arc";
import Slugs from "host:slugs";

function Bad() {
  let note = Artifact(\`\${Slugs.next()}.md\`);
}
`),
      ).toThrow(/Artifact note path cannot contain judge\(\) or host call/);
    });

    it("initializes dynamic Artifact path templates from entry args before the body", () => {
      const document = parse(`
"arc";

function Main(args = { slug: Str() }) {
  let note = Artifact(\`notes/\${args.slug}.md\`);
  $instruct(\`Update \${note}.\`);
}
`);
      const runtime = new Runtime()
        .add("dynamic-artifact-path-arc", document)
        .init();
      const brief = actionProgress(
        runtime.enterArc(
          arc("dynamic-artifact-path-arc", "Main"),
          () => EMPTY_DIALOG,
          { args: { slug: "./pricing" } },
        ),
      );

      expect(brief.instructions[0]?.text).toEqual([
        { kind: "text", value: "Update " },
        { kind: "artifact", path: "notes/./pricing.md" },
        { kind: "text", value: "." },
      ]);
    });

    it("artifact.initializer derives from earlier and bound Artifacts and survives reconstruction", () => {
      const source = `
"arc";
function Main(
  args = { input: Artifact(), replacement: Artifact() },
) {
  let source = Artifact("source/input.md");
  let derived = Artifact(\`root/\${source}\`);
  let fromArg = Artifact(\`copied/\${args.input}\`);
  source.$set(args.replacement);
  $instruct(\`Use \${derived} and \${fromArg}\`);
}
`;
      const firstRuntime = new Runtime()
        .add("artifact-derived-initializers", parse(source))
        .init();
      const first = actionProgress(
        firstRuntime.enterArc(
          arc("artifact-derived-initializers", "Main"),
          () => EMPTY_DIALOG,
          {
            args: {
              input: createArtifactValue("incoming/data.md"),
              replacement: createArtifactValue("changed.md"),
            },
          },
        ),
      );

      expect(rootTraversal(first).cells).toMatchObject({
        source: createArtifactValue("changed.md"),
        derived: createArtifactValue("root/source/input.md"),
        fromArg: createArtifactValue("copied/incoming/data.md"),
      });
      expect(first.instructions[0]?.text).toEqual([
        { kind: "text", value: "Use " },
        { kind: "artifact", path: "root/source/input.md" },
        { kind: "text", value: " and " },
        { kind: "artifact", path: "copied/incoming/data.md" },
      ]);

      const secondRuntime = new Runtime()
        .add("artifact-derived-initializers", parse(source))
        .init();
      const restored = actionProgress(
        secondRuntime.start(
          JSON.parse(JSON.stringify(first.traversals)) as ArcTraversalSet,
          () => EMPTY_DIALOG,
        ),
      );
      expect(rootTraversal(restored).cells).toMatchObject({
        source: createArtifactValue("changed.md"),
        derived: createArtifactValue("root/source/input.md"),
        fromArg: createArtifactValue("copied/incoming/data.md"),
      });
    });

    it("artifact.initializer rejects an unset later Artifact interpolation", () => {
      const runtime = new Runtime()
        .add(
          "artifact-forward-initializer",
          parse(`
"arc";
function Main() {
  let derived = Artifact(\`root/\${later}\`);
  let later = Artifact("later.md");
}
`),
        )
        .init();

      const terminal = actionTerminal(
        runtime.enterArc(
          arc("artifact-forward-initializer", "Main"),
          () => EMPTY_DIALOG,
        ),
      );
      expect(terminal.issues[0]).toMatchObject({
        reasonCode: "invalid-template-interpolation",
      });
    });

    it("artifact.initializer validates the complete path after Artifact projection", () => {
      const runtime = new Runtime()
        .add(
          "artifact-projected-invalid-path",
          parse(`
"arc";
function Main() {
  let source = Artifact("source.md");
  let derived = Artifact(\`../\${source}\`);
}
`),
        )
        .init();

      const terminal = actionTerminal(
        runtime.enterArc(
          arc("artifact-projected-invalid-path", "Main"),
          () => EMPTY_DIALOG,
        ),
      );
      expect(terminal.issues[0]).toMatchObject({
        reasonCode: "invalid-artifact-path",
        reason: expect.stringContaining('cannot contain ".." segments'),
      });
    });

    it("artifact.initializer evaluates once even when its path dependency changes in the body", () => {
      const runtime = new Runtime()
        .add(
          "stable-artifact-initializer",
          parse(`
"arc";
function Main() {
  let slug = Str();
  let note = Artifact(\`notes/\${slug}.md\`);
  slug.$set("changed");
  $instruct(\`Use \${note}\`);
}
`),
        )
        .init();
      const seeded = runtime.newTraversal(
        arc("stable-artifact-initializer", "Main"),
      );
      seeded.phase = "entered";
      seeded.enterCount = 1;
      seeded.cells.slug = "initial";

      const brief = startRun(runtime, [seeded], EMPTY_DIALOG);
      expect(rootTraversal(brief).cells.slug).toBe("changed");
      expect(rootTraversal(brief).cells.note).toEqual({
        $path: "notes/initial.md",
      });
      expect(brief.instructions[0]?.text).toEqual([
        { kind: "text", value: "Use " },
        { kind: "artifact", path: "notes/initial.md" },
      ]);
    });

    it("poisons traversal when an initialized Artifact path is invalid", () => {
      const document = parse(`
"arc";

function Main(args = { slug: Str() }) {
  let note = Artifact(\`notes/\${args.slug}.md\`);
  $instruct(\`Update \${note}.\`);
}
`);
      const runtime = new Runtime()
        .add("invalid-dynamic-artifact-path-arc", document)
        .init();
      const brief = actionTerminal(
        runtime.enterArc(
          arc("invalid-dynamic-artifact-path-arc", "Main"),
          () => EMPTY_DIALOG,
          { args: { slug: "../escape" } },
        ),
      );

      expect(rootTraversal(brief).phase).toBe("poisoned");
      expect(brief.issues).toEqual([
        expect.objectContaining({
          kind: "poisoned-traversal",
          reasonCode: "invalid-artifact-path",
          reason: expect.stringContaining(
            'Artifact path cannot contain ".." segments',
          ),
        }),
      ]);
    });

    it("poisons traversal when an empty or absolute Artifact path renders", () => {
      const empty = parse(`
"arc";

function Main(args = { slug: Str() }) {
  let note = Artifact(\`\${args.slug}\`);
  $instruct(\`Update \${note}.\`);
}
`);
      const emptyRuntime = new Runtime()
        .add("empty-artifact-path-arc", empty)
        .init();
      const emptyBrief = actionTerminal(
        emptyRuntime.enterArc(
          arc("empty-artifact-path-arc", "Main"),
          () => EMPTY_DIALOG,
          { args: { slug: "" } },
        ),
      );
      expect(rootTraversal(emptyBrief).phase).toBe("poisoned");
      expect(emptyBrief.issues).toEqual([
        expect.objectContaining({
          kind: "poisoned-traversal",
          reasonCode: "invalid-artifact-path",
        }),
      ]);

      const absolute = parse(`
"arc";

function Main(args = { slug: Str() }) {
  let note = Artifact(\`/\${args.slug}.md\`);
  $instruct(\`Update \${note}.\`);
}
`);
      const absoluteRuntime = new Runtime()
        .add("absolute-artifact-path-arc", absolute)
        .init();
      const absoluteBrief = actionTerminal(
        absoluteRuntime.enterArc(
          arc("absolute-artifact-path-arc", "Main"),
          () => EMPTY_DIALOG,
          { args: { slug: "report" } },
        ),
      );
      expect(rootTraversal(absoluteBrief).phase).toBe("poisoned");
      expect(absoluteBrief.issues).toEqual([
        expect.objectContaining({
          kind: "poisoned-traversal",
          reasonCode: "invalid-artifact-path",
        }),
      ]);
    });
  });

  describe("cell.observing", () => {
    it("rejects invalid cell declaration configs", () => {
      expect(() =>
        parse(`
"arc";
function Bad() {
  let ready = Bool(\`is \${user} ready\`);
}
`),
      ).toThrow(/Bool cell ready config must be an object literal/);

      expect(() =>
        parse(`
"arc";
function Bad() {
  let ready = Bool({
    observed: \`is \${user} ready\`,
  });
}
`),
      ).toThrow(/unsupported config key: observed/);

      expect(() =>
        parse(`
"arc";
function Bad() {
  let ready = Bool({
    observing: 1,
  });
}
`),
      ).toThrow(/Semantic text must be a string or template literal/);
    });

    it.each([
      [
        "duplicate declaration keys",
        `let topic = Str({
    observing: \`first\`,
    observing: \`second\`,
  });`,
      ],
      [
        "a declaration config followed by an assignment",
        `let topic = Str({ observing: \`first\` });
  topic.observing = \`second\`;`,
      ],
      [
        "repeated assignments",
        `let topic = Str();
  topic.observing = \`first\`;
  topic.observing = \`second\`;`,
      ],
    ])("rejects %s", (_case, declaration) => {
      expect(() =>
        parse(`
"arc";
function Main() {
  ${declaration}
}
`),
      ).toThrow("Duplicate cell config assignment: topic.observing");
    });

    it("prefers the per-call observation question over the declared observing", () => {
      const document = parse(`
"arc";

function Main() {
  let interest = Enum(["cold", "warm"], {
    observing: \`default question\`,
  });
  let ready = Bool({
    observing: \`default readiness\`,
  });
  $observe(interest, \`override question\`);
  $observeOrAsk(ready, \`override ask\`);
}
`);
      const runtime = new Runtime()
        .add("observe-override-arc", document)
        .init();
      const seeded = runtime.newTraversal(arc("observe-override-arc", "Main"));
      seeded.phase = "entered";

      const brief = startRun(runtime, [seeded], EMPTY_DIALOG);
      expect(brief.observations).toHaveLength(1);
      expect(brief.observations[0]!.mode).toBe("observe");
      expect(
        renderSemanticTextForTest(singleObservations(brief)[0]!.question),
      ).toBe("override question");

      const next = progressBrief(runtime, brief, {
        move: "proceed",
        observations: {
          [brief.observations[0]!.id]: { status: "resolved", value: "warm" },
        },
      });
      expect(next.observations).toHaveLength(1);
      expect(next.observations[0]!.mode).toBe("observeOrAsk");
      expect(
        renderSemanticTextForTest(singleObservations(next)[0]!.question),
      ).toBe("override ask");
    });

    it.each([
      ["an array", "Array(Str())"],
      ["a Struct", "Struct({ name: Str() })"],
    ])("rejects an observing assignment on %s cell", (_label, declaration) => {
      expect(() =>
        parse(`
"arc";
function Main() {
  let target = ${declaration};
  target.observing = \`the target\`;
  $observe(target);
}
`),
      ).toThrow(
        /target\.observing is only supported for scalar, Artifact, and Union cells/,
      );
    });

    it("rejects this.observing and accepts cell.$set()", () => {
      expect(() =>
        parse(`
"arc";
function Bad() {
  this.observing = \`nope\`;
}
`),
      ).toThrow(/this\.observing is not supported/);

      const document = parse(`
"arc";
function Good() {
  let ready = Bool();
  ready.$set(true);
}
`);

      expect(document.roots[0]?.statements[0]).toMatchObject({
        kind: "set",
        target: ["ready"],
        value: { kind: "literal", value: true },
      });
    });
  });

  describe("cell.bare-boolean", () => {
    it.each([
      ["branch condition", "ready"],
      ["logical AND operand", "ready && true"],
      ["logical OR operand", "false || ready"],
      ["negation operand", "!ready"],
      ["ternary condition", "ready ? true : false"],
    ])("warns on a bare cell in a %s", (_label, expression) => {
      const document = parse(`
"arc";

function Main() {
  let ready = Bool();
  ready.$set(true);
  if (${expression}) {
    $instruct(\`go\`);
  }
}
`);
      const lintIssues = analyzeDocument(document).lintIssues.filter(
        (issue) => issue.code === "bare-cell-boolean",
      );

      expect(lintIssues).toEqual([
        expect.objectContaining({
          code: "bare-cell-boolean",
          severity: "warning",
        }),
      ]);
    });

    it("warns inside a value expression and a boolean hook return", () => {
      const document = parse(`
"arc";

function Main() {
  let ready = Bool();
  let result = Bool();
  this.trigger = () => {
    $observe(ready);
    return ready;
  };
  result.$set(ready && true);
}
`);
      const lintIssues = analyzeDocument(document).lintIssues.filter(
        (issue) => issue.code === "bare-cell-boolean",
      );

      expect(lintIssues).toEqual([
        expect.objectContaining({ severity: "warning" }),
        expect.objectContaining({ severity: "warning" }),
      ]);
    });

    it("does not warn on explicit equality or isUnset()", () => {
      const document = parse(`
"arc";

function Main() {
  let ready = Bool();
  if (ready == true) {
    $instruct(\`ready\`);
  }
  if (ready.isUnset()) {
    ready.$set(true);
  }
}
`);
      const lintIssues = analyzeDocument(document).lintIssues.filter(
        (issue) => issue.code === "bare-cell-boolean",
      );

      expect(lintIssues).toEqual([]);
    });
  });

  describe("cell.boolean-position", () => {
    const booleanTest = (decl: string, test: string) =>
      `"arc";\nfunction Main() { ${decl} if (${test}) { $instruct(\`go\`); } }`;

    it.each([
      ["a Str cell", `let x = Str(); x.$set('a');`],
      ["a Num cell", `let x = Num(); x.$set(3);`],
      ["an Enum cell", `let x = Enum(['low', 'high']); x.$set('high');`],
      [
        "a Dialog.Cursor cell",
        `let x = Dialog.Cursor(); x.$set(Dialog.cursor);`,
      ],
    ])("rejects %s used directly as a boolean", (_label, decl) => {
      for (const test of [
        "x",
        "x && true",
        "false || x",
        "!x",
        "x ? true : false",
      ]) {
        expect(() => parse(booleanTest(decl, test))).toThrow(
          /NON_BOOLEAN_CONDITION/,
        );
      }
    });

    it("accepts an explicit comparison of a non-Bool cell", () => {
      expect(() =>
        parse(booleanTest(`let x = Num(); x.$set(3);`, "x > 0")),
      ).not.toThrow();
    });

    it("rejects a non-boolean && operand in a value position", () => {
      expect(() =>
        parse(
          `"arc";\nfunction Main() { let s = Str(); s.$set('a'); let f = Bool(); f.$set(s && true); $instruct(\`go\`); }`,
        ),
      ).toThrow(/NON_BOOLEAN_CONDITION/);
    });

    it("rejects a non-boolean value in a trigger if-test", () => {
      expect(() =>
        parse(
          `"arc";\nfunction Main() { let topic = Str(); this.trigger = () => { $observe(topic); if (topic) { return true; } return false; }; $instruct(\`go\`); }`,
        ),
      ).toThrow(/NON_BOOLEAN_CONDITION/);
    });

    it("rejects a non-boolean trigger return", () => {
      expect(() =>
        parse(
          `"arc";\nfunction Main() { let topic = Str(); this.trigger = () => topic; $instruct(\`go\`); }`,
        ),
      ).toThrow(/NON_BOOLEAN_CONDITION/);
    });

    it("rejects a non-boolean catchDeflection return", () => {
      expect(() =>
        parse(
          `"arc";\nfunction Main() { let topic = Str(); this.catchDeflection = () => topic; topic.$set("pricing"); $instruct(\`go\`); }`,
        ),
      ).toThrow(/NON_BOOLEAN_CONDITION/);
    });

    it("checks statically typed array elements and map spans in boolean positions", () => {
      expect(() =>
        parse(
          `"arc";\nfunction Main() { let items = Array(Str()); items.$set(["x"]); if (items[0]) { $instruct(\`go\`); } }`,
        ),
      ).toThrow(/NON_BOOLEAN_CONDITION/);
      expect(() =>
        parse(
          `"arc";\nfunction Main() { let items = Array(Str()); items.$set(["x"]); items.$map(() => { if (span.item) { $instruct(\`go\`); } }); }`,
        ),
      ).toThrow(/NON_BOOLEAN_CONDITION/);
      expect(() =>
        parse(
          `"arc";\nfunction Main() { let items = Array(Str()); items.$set(["x"]); items.$map(() => { if (span.index) { $instruct(\`go\`); } }); }`,
        ),
      ).toThrow(/NON_BOOLEAN_CONDITION/);
      expect(() =>
        parse(
          `"arc";\nfunction Main() { let items = Array(Bool()); items.$set([true]); if (items[0]) { $instruct(\`element\`); } items.$map(() => { if (span.item) { $instruct(\`span\`); } }); }`,
        ),
      ).not.toThrow();
    });

    it("poisons when an unknown-typed host call resolves to a non-boolean condition", () => {
      const document = parse(`
"arc";

import Flags from "host:flags";

function Main() {
  if (Flags.enabled()) {
    $instruct(\`go\`);
  }
}
`);
      const runtime = new Runtime()
        .add("host-boolean-position-arc", document)
        .init();
      const seeded = runtime.newTraversal(
        arc("host-boolean-position-arc", "Main"),
      );
      seeded.phase = "entered";

      const first = startRun(runtime, [seeded], EMPTY_DIALOG);
      expect(first.hostCalls).toHaveLength(1);

      const retried = progressBrief(runtime, first, {
        move: "proceed",
        hostCalls: {
          [first.hostCalls[0]!.id]: { status: "resolved", value: "enabled" },
        },
      });

      expect(rootTraversal(retried).phase).toBe("entered");
      expect(retried.hostCalls[0]?.id).toBe(first.hostCalls[0]!.id);
      expect(retried.issues).toEqual([
        expect.objectContaining({
          kind: "invalid-item",
          reasonCode: "host-call-result-type",
        }),
      ]);
    });
  });

  describe("cell.dead-read", () => {
    it("errors on a cell read but never assigned anywhere in scope", () => {
      const document = parse(`
"arc";

function Main() {
  let ready = Bool();
  if (ready == true) {
    $instruct(\`go\`);
  }
}
`);
      const lintIssues = analyzeDocument(document).lintIssues.filter((issue) =>
        issue.code.startsWith("read-"),
      );

      expect(lintIssues).toEqual([
        expect.objectContaining({
          code: "read-without-assignment",
          severity: "error",
        }),
      ]);
    });

    it("notices a cell read before it is set on the same path", () => {
      const document = parse(`
"arc";

function Main() {
  let ready = Bool();
  if (ready == true) {
    $instruct(\`go\`);
  }
  ready.$set(true);
}
`);
      const lintIssues = analyzeDocument(document).lintIssues.filter((issue) =>
        issue.code.startsWith("read-"),
      );

      expect(lintIssues).toEqual([
        expect.objectContaining({
          code: "read-before-assignment",
          severity: "notice",
        }),
      ]);
    });

    it("treats a decorated write as a root read rather than initialization", () => {
      const document = parse(`
"arc";
function Main() {
  let items = Array(Str());
  items[0].$set("x");
}
`);
      const lintIssues = analyzeDocument(document).lintIssues.filter((issue) =>
        issue.code.startsWith("read-"),
      );

      expect(lintIssues).toEqual([
        expect.objectContaining({
          code: "read-without-assignment",
          severity: "error",
        }),
      ]);
    });

    it("records a dynamic target accessor as a cell read", () => {
      const document = parse(`
"arc";
function Main() {
  let items = Array(Str());
  let index = Num();
  items.$set(["a", "b"]);
  items[index].$set("x");
}
`);
      const lintIssues = analyzeDocument(document).lintIssues.filter((issue) =>
        issue.code.startsWith("read-"),
      );

      expect(lintIssues).toEqual([
        expect.objectContaining({
          code: "read-without-assignment",
          severity: "error",
        }),
      ]);
    });

    it("accepts a cell set before it is read", () => {
      const document = parse(`
"arc";

function Main() {
  let ready = Bool();
  ready.$set(true);
  if (ready == true) {
    $instruct(\`go\`);
  }
}
`);
      const lintIssues = analyzeDocument(document).lintIssues.filter((issue) =>
        issue.code.startsWith("read-"),
      );

      expect(lintIssues).toEqual([]);
    });

    it("counts a cell interpolated into instruction text as a read", () => {
      const document = parse(`
"arc";

function Main() {
  let topic = Str();
  $instruct(\`let us talk about \${topic}\`);
}
`);
      const lintIssues = analyzeDocument(document).lintIssues.filter((issue) =>
        issue.code.startsWith("read-"),
      );

      expect(lintIssues).toEqual([
        expect.objectContaining({
          code: "read-without-assignment",
          severity: "error",
        }),
      ]);
    });

    it("notices a semantic-text read before the cell is set", () => {
      const document = parse(`
"arc";

function Main() {
  let topic = Str();
  $instruct(\`let us talk about \${topic}\`);
  topic.$set(\`pricing\`);
}
`);
      const lintIssues = analyzeDocument(document).lintIssues.filter((issue) =>
        issue.code.startsWith("read-"),
      );

      expect(lintIssues).toEqual([
        expect.objectContaining({
          code: "read-before-assignment",
          severity: "notice",
        }),
      ]);
    });

    it("counts a $map results array as an assignment of that cell", () => {
      const document = parse(`
"arc";

function Main() {
  let items = Array(Str());
  let labels = Array(Str());
  items.$set(["a", "b"]);
  items.$map(() => span.result.$set(span.item), labels);
  $instruct(\`Report \${labels}.\`);
}
`);
      const lintIssues = analyzeDocument(document).lintIssues.filter((issue) =>
        issue.code.startsWith("read-"),
      );

      expect(lintIssues).toEqual([]);
    });

    it("errors on a $map over a receiver array that is never assigned", () => {
      const document = parse(`
"arc";

function Main() {
  let items = Array(Str());
  items.$map(() => $instruct(\`Review \${span.item}.\`));
}
`);
      const lintIssues = analyzeDocument(document).lintIssues.filter((issue) =>
        issue.code.startsWith("read-"),
      );

      expect(lintIssues).toEqual([
        expect.objectContaining({
          code: "read-without-assignment",
          severity: "error",
        }),
      ]);
    });

    it("errors on a $map callback reading a cell nothing assigns", () => {
      const document = parse(`
"arc";

function Main() {
  let items = Array(Str());
  let tone = Str();
  items.$set(["a"]);
  items.$map(() => $instruct(\`Review \${span.item} in a \${tone} tone.\`));
}
`);
      const lintIssues = analyzeDocument(document).lintIssues.filter((issue) =>
        issue.code.startsWith("read-"),
      );

      expect(lintIssues).toEqual([
        expect.objectContaining({
          code: "read-without-assignment",
          severity: "error",
        }),
      ]);
    });

    it("accepts a cell a $map callback assigns and a later statement reads", () => {
      const document = parse(`
"arc";

function Main() {
  let items = Array(Str());
  let reviewed = Bool();
  items.$set(["a"]);
  items.$map(() => reviewed.$set(true));
  if (reviewed == true) {
    $instruct(\`done\`);
  }
}
`);
      const lintIssues = analyzeDocument(document).lintIssues.filter((issue) =>
        issue.code.startsWith("read-"),
      );

      // The callback assigns it, so the read is not dead; an empty input runs
      // the callback zero times, so the read is still ordered before a certain
      // assignment.
      expect(lintIssues).toEqual([
        expect.objectContaining({
          code: "read-before-assignment",
          severity: "notice",
        }),
      ]);
    });

    it("does not flag a child reading a cell its ancestor assigns", () => {
      const document = parse(`
"arc";

function Main() {
  let ready = Bool();
  ready.$set(true);
  $enter(Child);

  function Child() {
    if (ready == true) {
      $instruct(\`go\`);
    }
  }
}
`);
      const lintIssues = analyzeDocument(document).lintIssues.filter((issue) =>
        issue.code.startsWith("read-"),
      );

      expect(lintIssues).toEqual([]);
    });

    it("reports invalid-template-interpolation for unset ordinary and Artifact values in value templates", () => {
      const cases = [
        {
          name: "ordinary",
          declaration: "let topic = Str();",
          setup: "",
        },
        {
          name: "artifact",
          declaration: 'let topic = Artifact("topic.md");',
          setup: "topic.$unset();",
        },
      ];

      for (const testCase of cases) {
        const runtime = new Runtime()
          .add(
            `value-string-unset-${testCase.name}`,
            parse(`
"arc";
function Main() {
  ${testCase.declaration}
  let summary = Str();
  ${testCase.setup}
  summary.$set(\`topic-\${topic}\`);
}
`),
          )
          .init();
        const terminal = actionTerminal(
          runtime.enterArc(
            arc(`value-string-unset-${testCase.name}`, "Main"),
            () => EMPTY_DIALOG,
          ),
        );

        expect(rootTraversal(terminal).phase).toBe("poisoned");
        expect(terminal.issues).toEqual([
          expect.objectContaining({
            kind: "poisoned-traversal",
            reasonCode: "invalid-template-interpolation",
          }),
        ]);
      }
    });

    it("rejects a dialog cursor producer in a value template", () => {
      expect(() =>
        parse(`
"arc";
function Main() {
  let cursor = Dialog.Cursor();
  let text = Str();
  cursor.$set(Dialog.cursor);
  text.$set(\`cursor-\${cursor}\`);
}
`),
      ).toThrow(/INVALID_TEMPLATE_INTERPOLATION/);
    });

    it("rejects a declared struct array producer in a value template", () => {
      expect(() =>
        parse(`
"arc";
function Main() {
  let rows = Array(Struct({ a: Num() }));
  let text = Str();
  rows.$set([{ a: 1 }]);
  text.$set(\`rows-\${rows}\`);
}
`),
      ).toThrow(/INVALID_TEMPLATE_INTERPOLATION/);
    });

    it("reports invalid-template-interpolation for unset semantic-text interpolation", () => {
      const document = parse(`
"arc";

function Main() {
  let topic = Str();
  $instruct(\`talk about \${topic}\`);
  topic.$set(\`pricing\`);
}
`);

      const runtime = new Runtime()
        .add("semantic-string-unset-arc", document)
        .init();
      const seeded = runtime.newTraversal(
        arc("semantic-string-unset-arc", "Main"),
      );
      seeded.phase = "entered";

      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      expect(rootTraversal(brief).phase).toBe("poisoned");
      expect(brief.issues).toEqual([
        expect.objectContaining({
          kind: "poisoned-traversal",
          reasonCode: "invalid-template-interpolation",
        }),
      ]);
    });

    it("poisons traversal when set() reads an unset cell", () => {
      const document = parse(`
"arc";

function Main() {
  let source = Str();
  let copy = Str();
  copy.$set(source);
}
`);
      const runtime = new Runtime().add("dead-read-set-arc", document).init();
      const seeded = runtime.newTraversal(arc("dead-read-set-arc", "Main"));
      seeded.phase = "entered";

      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      expect(rootTraversal(brief).phase).toBe("poisoned");
      expect(brief.issues).toEqual([
        expect.objectContaining({
          kind: "poisoned-traversal",
          reasonCode: "invalid-cell-assignment",
        }),
      ]);
    });

    // Pins reference validation: undeclared cell references reject at parse.
    it("rejects unknown cell references", () => {
      const source = `
"arc";
function Bad() {
  if (missing == true) {
    $enter(Step);
  }
  function Step() {
    $instruct(\`hi\`);  }
}
`;

      expect(() => parse(source)).toThrow(/UNKNOWN_CELL/);
    });
  });

  describe("cell.array", () => {
    it("parses Array(elementCell) as an array cell carrying its element spec", () => {
      const document = parse(`
"arc";
function Main() {
  let findings = Array(Str({ observing: \`a finding \${user} mentioned\` }));
  let scores = Array(RangedInt(1, 5));
}
`);

      expect(document.roots[0]?.cells).toEqual([
        {
          name: "findings",
          type: "array",
          element: {
            type: "string",
            observing: expect.objectContaining({ kind: "template-string" }),
          },
          loc: expect.any(Object),
        },
        {
          name: "scores",
          type: "array",
          element: {
            type: "number",
            observeAs: { kind: "integer", min: 1, max: 5 },
          },
          loc: expect.any(Object),
        },
      ]);
    });

    it("rejects a bare element constructor, nesting, and extra arguments in Array()", () => {
      expect(() =>
        parse(`"arc";\nfunction Main() { let findings = Array(Str); }`),
      ).toThrow(/element must be a constructed declaration/);
      expect(() =>
        parse(`"arc";\nfunction Main() { let grid = Array(Array(Str())); }`),
      ).toThrow(/cannot nest arrays/);
      expect(() =>
        parse(`"arc";\nfunction Main() { let two = Array(Str(), Str()); }`),
      ).toThrow(/takes exactly one element constructor/);
    });

    it("parses direct and decorated cell targets into root-plus-accessor tuples", () => {
      const document = parse(`
"arc";
function Main() {
  let items = Array(Str());
  let index = Num();
  items.$set(["a", "b"]);
  items[0].$set("x");
  items[index].$set("y");
  $observe(items[index]);
}
`);

      expect(document.roots[0]?.statements).toMatchObject([
        { kind: "set", target: ["items"] },
        {
          kind: "set",
          target: ["items", { kind: "literal", value: 0 }],
        },
        {
          kind: "set",
          target: ["items", { kind: "cell", name: "index" }],
        },
        {
          kind: "observe",
          target: ["items", { kind: "cell", name: "index" }],
        },
      ]);
    });

    it("normalizes raw nested cell-target AST accessors from root outward", () => {
      // Current cell schemas reject this path during document validation. Call
      // the AST helper directly to protect recursive normalization order.
      const nested = parseExpressionAt("a.b[i]", 0, {
        ecmaVersion: "latest",
      });
      const dotted = parseExpressionAt("a.b", 0, { ecmaVersion: "latest" });
      const bracketed = parseExpressionAt('a["b"]', 0, {
        ecmaVersion: "latest",
      });

      expect(parseCellTarget(nested)).toEqual([
        "a",
        { kind: "literal", value: "b" },
        { kind: "cell", name: "i" },
      ]);
      expect(parseCellTarget(dotted)).toEqual(parseCellTarget(bracketed));
    });

    it("normalizes dot access as a string accessor and rejects scalar traversal", () => {
      const document = parse(`
"arc";
function Main() {
  let items = Array(Str());
  items.value.$set("x");
}
`);
      expect(document.roots[0]?.statements[0]).toMatchObject({
        kind: "set",
        target: ["items", { kind: "literal", value: "value" }],
      });

      expect(() =>
        parse(`
"arc";
function Main() {
  let item = Str();
  item.value.$set("x");
}
`),
      ).toThrow(/CELL_TARGET_NON_CONTAINER/);
    });

    it("rejects access past an array's scalar element", () => {
      expect(() =>
        parse(`
"arc";
function Main() {
  let items = Array(Str());
  items[0][0].$set("x");
}
`),
      ).toThrow(/CELL_TARGET_NON_CONTAINER/);
    });

    it("keeps unset off array elements and keeps returns root assignment unsupported", () => {
      expect(() =>
        parse(`
"arc";
function Main() {
  let items = Array(Str());
  items[0].$unset();
}
`),
      ).toThrow(/\$unset\(\) requires a direct cell target/);
      expect(() =>
        parse(`
"arc";
function Main() {
  returns.$set({ value: true });
}
`),
      ).toThrow(/returns\.\$set\(\.\.\.\) is not supported/);
    });
  });

  describe("cell.array-values", () => {
    it("stores a whole array literal via $set", () => {
      const document = parse(`
"arc";
function Main() {
  let items = Array(Str());
  items.$set(["a", "b", "c"]);
}
`);
      const runtime = new Runtime().add("array-set-arc", document).init();
      const seeded = runtime.newTraversal(arc("array-set-arc", "Main"));
      seeded.phase = "entered";
      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      expect(rootTraversal(brief).cells.items).toEqual(["a", "b", "c"]);
    });

    it("replaces one existing array element without changing its siblings", () => {
      const document = parse(`
"arc";
function Main() {
  let items = Array(Str());
  items.$set(["a", "b", "c"]);
  items[1].$set("B");
}
`);
      const runtime = new Runtime()
        .add("array-element-set-arc", document)
        .init();
      const seeded = runtime.newTraversal(arc("array-element-set-arc", "Main"));
      seeded.phase = "entered";

      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      expect(rootTraversal(brief).cells.items).toEqual(["a", "B", "c"]);
    });

    it("uses a dynamic index for an array-element write", () => {
      const document = parse(`
"arc";
function Main() {
  let items = Array(Str());
  let index = Num();
  items.$set(["a", "b", "c"]);
  index.$set(2);
  items[index].$set("C");
}
`);
      const runtime = new Runtime()
        .add("array-element-dynamic-set-arc", document)
        .init();
      const seeded = runtime.newTraversal(
        arc("array-element-dynamic-set-arc", "Main"),
      );
      seeded.phase = "entered";

      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      expect(rootTraversal(brief).cells.items).toEqual(["a", "b", "C"]);
    });

    it.each([
      ["unset", "", "unset-value"],
      ["fractional", 'items.$set(["a"]);', "invalid-array-index", "0.5"],
      ["out-of-range", 'items.$set(["a"]);', "array-index-out-of-range", "1"],
    ])(
      "poisons an element write with an %s array target",
      (_caseName, setup, reasonCode, index = "0") => {
        const document = parse(`
"arc";
function Main() {
  let items = Array(Str());
  ${setup}
  items[${index}].$set("x");
}
`);
        const runtime = new Runtime()
          .add(`array-element-${_caseName}-arc`, document)
          .init();
        const seeded = runtime.newTraversal(
          arc(`array-element-${_caseName}-arc`, "Main"),
        );
        seeded.phase = "entered";

        const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

        expect(rootTraversal(brief).phase).toBe("poisoned");
        expect(brief.issues).toEqual([
          expect.objectContaining({
            kind: "poisoned-traversal",
            reasonCode,
          }),
        ]);
      },
    );

    it("poisons a hand-authored negative array target index", () => {
      const document = parse(`
"arc";
function Main() {
  let items = Array(Str());
  items.$set(["a"]);
  items[0].$set("x");
}
`);
      const action = document.roots[0]!.statements[1] as SetAction;
      action.target[1] = { kind: "literal", value: -1 };
      const runtime = new Runtime()
        .add("array-element-negative-arc", document)
        .init();
      const seeded = runtime.newTraversal(
        arc("array-element-negative-arc", "Main"),
      );
      seeded.phase = "entered";

      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      expect(rootTraversal(brief).phase).toBe("poisoned");
      expect(brief.issues).toEqual([
        expect.objectContaining({
          kind: "poisoned-traversal",
          reasonCode: "invalid-array-index",
        }),
      ]);
    });

    it("poisons a non-numeric dynamic array target index", () => {
      const document = parse(`
"arc";
function Main() {
  let items = Array(Str());
  let index = Str();
  items.$set(["a"]);
  index.$set("first");
  items[index].$set("x");
}
`);
      const runtime = new Runtime()
        .add("array-element-string-index-arc", document)
        .init();
      const seeded = runtime.newTraversal(
        arc("array-element-string-index-arc", "Main"),
      );
      seeded.phase = "entered";

      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      expect(rootTraversal(brief).phase).toBe("poisoned");
      expect(brief.issues).toEqual([
        expect.objectContaining({
          kind: "poisoned-traversal",
          reasonCode: "invalid-array-index",
        }),
      ]);
    });

    it("does not apply array-element observation bounds to direct writes", () => {
      const document = parse(`
"arc";
function Main() {
  let scores = Array(RangedInt(1, 5));
  scores.$set([3]);
  scores[0].$set(6);
}
`);
      const runtime = new Runtime()
        .add("array-element-bounds-arc", document)
        .init();
      const seeded = runtime.newTraversal(
        arc("array-element-bounds-arc", "Main"),
      );
      seeded.phase = "entered";

      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      expect(rootTraversal(brief).phase).toBe("completed");
      expect(rootTraversal(brief).cells.scores).toEqual([6]);
    });

    it("clears a set array via $unset", () => {
      const document = parse(`
"arc";
function Main() {
  let items = Array(Str());
  let wasSet = Bool();
  items.$set(["a", "b", "c"]);
  if (items.isUnset() == false) {
    wasSet.$set(true);
  }
  items.$unset();
}
`);
      const runtime = new Runtime().add("array-unset-arc", document).init();
      const seeded = runtime.newTraversal(arc("array-unset-arc", "Main"));
      seeded.phase = "entered";
      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      // `wasSet` witnesses the array held a value; `$unset()` then cleared it.
      expect(rootTraversal(brief).cells.wasSet).toBe(true);
      expect(rootTraversal(brief).cells.items).toBeUndefined();
    });

    it("compares arrays structurally by value, order, and length", () => {
      const document = parse(`
"arc";
function Main() {
  let items = Array(Str());
  let same = Bool();
  let reordered = Bool();
  let shorter = Bool();
  let different = Bool();
  let neqSame = Bool();
  let neqReordered = Bool();
  items.$set(["a", "b"]);
  if (items == ["a", "b"]) { same.$set(true); } else { same.$set(false); }
  if (items == ["b", "a"]) { reordered.$set(true); } else { reordered.$set(false); }
  if (items == ["a"]) { shorter.$set(true); } else { shorter.$set(false); }
  if (items == ["x", "y"]) { different.$set(true); } else { different.$set(false); }
  if (items != ["a", "b"]) { neqSame.$set(true); } else { neqSame.$set(false); }
  if (items != ["b", "a"]) { neqReordered.$set(true); } else { neqReordered.$set(false); }
}
`);
      const runtime = new Runtime().add("array-eq-arc", document).init();
      const seeded = runtime.newTraversal(arc("array-eq-arc", "Main"));
      seeded.phase = "entered";
      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      const cells = rootTraversal(brief).cells;
      // Only the identical list matches; reordered, shorter, and value-different
      // lists compare unequal — an all-arrays-equal impl would fail these.
      expect(cells.same).toBe(true);
      expect(cells.reordered).toBe(false);
      expect(cells.shorter).toBe(false);
      expect(cells.different).toBe(false);
      // `!=` between two set arrays is the negation, distinguishing values —
      // an impl returning false for every set-array inequality would fail
      // `neqReordered`.
      expect(cells.neqSame).toBe(false);
      expect(cells.neqReordered).toBe(true);
    });

    it("compares arrays with different element types by value", () => {
      const document = parse(`
"arc";
function Main() {
  let numbers = Array(Num());
  let strings = Array(Str());
  let filled = Bool();
  let empty = Bool();
  numbers.$set([1]);
  strings.$set(["1"]);
  filled.$set(numbers == strings);
  numbers.$set([]);
  strings.$set([]);
  empty.$set(numbers == strings);
}
`);
      const runtime = new Runtime()
        .add("array-cross-type-equality", document)
        .init();
      const seeded = runtime.newTraversal(
        arc("array-cross-type-equality", "Main"),
      );
      seeded.phase = "entered";
      expect(
        rootTraversal(startTerminal(runtime, [seeded], EMPTY_DIALOG)).cells,
      ).toMatchObject({ filled: false, empty: true });
    });

    it.each([
      ["string", ["1"]],
      ["object", [{ path: "one" }]],
    ])(
      "rejects a dynamic %s array against a numeric array before equality",
      (caseName, reported) => {
        const document = parse(`
"arc";
import Values from "host:values";
function Main() {
  let numbers = Array(Num());
  let same = Bool();
  numbers.$set([1]);
  same.$set(numbers == Values.nextNumbers());
}
`);
        const source = `array-dynamic-${caseName}`;
        const runtime = new Runtime().add(source, document).init();
        const seeded = runtime.newTraversal(arc(source, "Main"));
        seeded.phase = "entered";

        const first = startRun(runtime, [seeded], EMPTY_DIALOG);
        const retried = progressBrief(runtime, first, {
          move: "proceed",
          hostCalls: {
            [first.hostCalls[0]!.id]: { status: "resolved", value: reported },
          },
        });

        expect(rootTraversal(retried).phase).toBe("entered");
        expect(retried.hostCalls[0]?.id).toBe(first.hostCalls[0]!.id);
        expect(retried.issues).toContainEqual(
          expect.objectContaining({ reasonCode: "host-call-result-type" }),
        );
      },
    );

    it("applies the unset-comparison rule to an unset array", () => {
      const document = parse(`
"arc";
function Main() {
  let items = Array(Str());
  let eqUnset = Bool();
  let neqUnset = Bool();
  eqUnset.$set(items == ["a"]);
  neqUnset.$set(items != ["a"]);
}
`);
      const runtime = new Runtime().add("array-unset-cmp-arc", document).init();
      const seeded = runtime.newTraversal(arc("array-unset-cmp-arc", "Main"));
      seeded.phase = "entered";
      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      expect(rootTraversal(brief).cells.eqUnset).toBe(false);
      expect(rootTraversal(brief).cells.neqUnset).toBe(true);
    });

    it("interpolates an array value into a template as comma-joined text", () => {
      const document = parse(`
"arc";
function Main() {
  let items = Array(Str());
  let summary = Str();
  items.$set(["a", "b", "c"]);
  summary.$set(\`items: \${items}\`);
}
`);
      const runtime = new Runtime().add("array-template-arc", document).init();
      const seeded = runtime.newTraversal(arc("array-template-arc", "Main"));
      seeded.phase = "entered";
      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      expect(rootTraversal(brief).cells.summary).toBe("items: a,b,c");
    });

    it("rejects ordering, boolean, and negation of a whole array at parse", () => {
      expect(() =>
        parse(
          `"arc";\nfunction Main() { let items = Array(Str()); let f = Bool(); if (items > ["a"]) { f.$set(true); } }`,
        ),
      ).toThrow(/ARRAY_ORDERING/);
      expect(() =>
        parse(
          `"arc";\nfunction Main() { let items = Array(Str()); let f = Bool(); if (items && f) { f.$set(true); } }`,
        ),
      ).toThrow(/NON_BOOLEAN_CONDITION/);
      expect(() =>
        parse(
          `"arc";\nfunction Main() { let items = Array(Str()); let f = Bool(); if (!items) { f.$set(true); } }`,
        ),
      ).toThrow(/NON_BOOLEAN_CONDITION/);
    });

    it("allows a fractional direct write through RangedInt array shorthand", () => {
      const document = parse(`
"arc";
function Main() {
  let scores = Array(RangedInt(1, 5));
  scores.$set([1, 2.5]);
}
`);
      const runtime = new Runtime().add("array-frac-arc", document).init();
      const seeded = runtime.newTraversal(arc("array-frac-arc", "Main"));
      seeded.phase = "entered";
      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      expect(rootTraversal(brief).phase).toBe("completed");
      expect(rootTraversal(brief).cells.scores).toEqual([1, 2.5]);
    });

    it("allows an out-of-observation-range direct array write", () => {
      const document = parse(`
"arc";
function Main() {
  let scores = Array(RangedInt(1, 5));
  scores.$set([1, 9]);
}
`);
      const runtime = new Runtime().add("array-range-arc", document).init();
      const seeded = runtime.newTraversal(arc("array-range-arc", "Main"));
      seeded.phase = "entered";
      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      expect(rootTraversal(brief).phase).toBe("completed");
      expect(rootTraversal(brief).cells.scores).toEqual([1, 9]);
    });
  });

  describe("cell.array-read", () => {
    it("reads an element by bracket index and reads length", () => {
      const document = parse(`
"arc";
function Main() {
  let items = Array(Str());
  let first = Str();
  let count = Num();
  items.$set(["x", "y", "z"]);
  first.$set(items[0]);
  count.$set(items.length);
}
`);
      const runtime = new Runtime().add("array-read-arc", document).init();
      const seeded = runtime.newTraversal(arc("array-read-arc", "Main"));
      seeded.phase = "entered";
      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      expect(rootTraversal(brief).cells.first).toBe("x");
      expect(rootTraversal(brief).cells.count).toBe(3);
    });

    it("poisons the traversal on an out-of-range index", () => {
      const document = parse(`
"arc";
function Main() {
  let items = Array(Str());
  let first = Str();
  items.$set(["only"]);
  first.$set(items[3]);
}
`);
      const runtime = new Runtime().add("array-oob-arc", document).init();
      const seeded = runtime.newTraversal(arc("array-oob-arc", "Main"));
      seeded.phase = "entered";
      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      expect(rootTraversal(brief).phase).toBe("poisoned");
      expect(brief.issues).toEqual([
        expect.objectContaining({
          kind: "poisoned-traversal",
          reasonCode: "array-index-out-of-range",
        }),
      ]);
    });

    it("poisons the traversal when indexing or reading length of an unset array", () => {
      const document = parse(`
"arc";
function Main() {
  let items = Array(Str());
  let count = Num();
  count.$set(items.length);
}
`);
      const runtime = new Runtime().add("array-unset-arc", document).init();
      const seeded = runtime.newTraversal(arc("array-unset-arc", "Main"));
      seeded.phase = "entered";
      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      expect(rootTraversal(brief).phase).toBe("poisoned");
      expect(brief.issues).toEqual([
        expect.objectContaining({
          kind: "poisoned-traversal",
          reasonCode: "unset-value",
        }),
      ]);
    });

    it("rejects reading length of a non-array cell at parse", () => {
      expect(() =>
        parse(
          `"arc";\nfunction Main() { let note = Str(); let n = Num(); n.$set(note.length); }`,
        ),
      ).toThrow(/LENGTH_NON_ARRAY/);
    });
  });

  describe("cell.struct", () => {
    const REQUEST_SOURCE = `
"arc";

function Main() {
  let request = Struct(
    {
      destination: Str({ observing: \`the requested destination\` }),
      preferences: Struct({
        seating: Str({ observing: \`the requested seating\` }),
        accessible: Bool(),
      }),
      tags: Array(Str()),
    },
    { observing: \`the travel request\` },
  );

  $instruct(\`before \${request.isUnset()} \${request.destination == "Tokyo"}\`);
  request.$set({
    destination: "Tokyo",
    preferences: { seating: "aisle", accessible: true },
    tags: [],
  });
  request.preferences.seating.$set("window");
  $instruct(\`after \${request.isUnset()} \${request.destination} \${request.preferences.seating}\`);
}
`;

    function startStruct(source = REQUEST_SOURCE) {
      const document = parse(source);
      const runtime = new Runtime().add("struct-arc", document).init();
      const seeded = runtime.newTraversal(arc("struct-arc", "Main"));
      seeded.phase = "entered";
      return { runtime, document, seeded };
    }

    it("struct.declaration parses nested observable fields and the whole-record question", () => {
      const { document } = startStruct();
      const cell = document.roots[0]!.cells[0]!;
      expect(cell).toMatchObject({
        name: "request",
        type: "struct",
        observing: { kind: "template-string" },
        fields: {
          destination: { type: "string", observing: {} },
          preferences: {
            type: "struct",
            fields: {
              seating: { type: "string" },
              accessible: { type: "boolean" },
            },
          },
          tags: { type: "array", element: { type: "string" } },
        },
      });
    });

    it.each([
      [
        "a Dialog.Cursor field",
        "Struct({ at: Dialog.Cursor() })",
        /request\.at must be a scalar, Artifact, Union, observable Array, or Struct constructor/,
      ],
      [
        "an unsafe field name",
        "Struct({ __proto__: Str() })",
        /invalid field name "__proto__"/,
      ],
      [
        "an isUnset field name",
        "Struct({ isUnset: Str() })",
        /invalid field name "isUnset"/,
      ],
      [
        "a $-prefixed field name",
        "Struct({ $set: Str() })",
        /invalid field name "\$set"/,
      ],
      [
        "a repeated field",
        'Struct({ a: Str(), "a": Str() })',
        /repeats field a/,
      ],
      ["a spread field", "Struct({ ...rest })", /fields do not support spread/],
      [
        "a non-object field map",
        "Struct(Str())",
        /fields must be an object literal/,
      ],
    ])("struct.declaration rejects %s", (_case, declaration, message) => {
      expect(() =>
        parse(`
"arc";
function Main() {
  let request = ${declaration};
}
`),
      ).toThrow(message);
    });

    it("struct.setness keeps a Struct unset until a complete record is written and then reads its fields", () => {
      const { runtime, seeded } = startStruct();
      const first = startRun(runtime, [seeded], EMPTY_DIALOG);
      expect(first.instructions.map((item) => item.text)).toEqual([
        "before true false",
      ]);
      const second = progressBrief(runtime, first, {
        move: "proceed",
        instructions: appliedInstructions(first),
      });
      expect(rootTraversal(second).cells.request).toEqual({
        destination: "Tokyo",
        preferences: { seating: "window", accessible: true },
        tags: [],
      });
      expect(second.instructions.map((item) => item.text)).toEqual([
        "after false Tokyo window",
      ]);
    });

    it("struct.access reads a field of an unset Struct as an unset read", () => {
      const { runtime, seeded } = startStruct(`
"arc";

function Main() {
  let request = Struct({ name: Str(), age: Num() });
  let copied = Str();
  copied.$set(request.name);
}
`);
      const brief = actionTerminal(runtime.start([seeded], () => EMPTY_DIALOG));
      expect(brief.outcome).toBe("poisoned");
      expect(brief.issues).toContainEqual(
        expect.objectContaining({
          kind: "poisoned-traversal",
          reasonCode: "invalid-cell-assignment",
          reason: "copied.$set() requires a set value",
        }),
      );
      expect(rootTraversal(brief).cells.copied).toBeUndefined();
    });

    it("struct.field-target rejects a field write into an unset Struct before evaluating its value", () => {
      const { runtime, seeded } = startStruct(`
"arc";

function Main() {
  let request = Struct({ name: Str(), approved: Bool() });
  request.approved.$set(judge(\`whether the request is approved\`));
}
`);
      const brief = actionTerminal(runtime.start([seeded], () => EMPTY_DIALOG));
      expect(brief.outcome).toBe("poisoned");
      expect(brief.issues).toContainEqual(
        expect.objectContaining({
          kind: "poisoned-traversal",
          reasonCode: "unset-value",
          reason: "Cannot access a field of unset Struct request",
        }),
      );
      expect(rootTraversal(brief).cells.request).toBeUndefined();
    });

    it("struct.field-target rejects a field observation on an unset Struct before emitting a brief", () => {
      const { runtime, seeded } = startStruct(`
"arc";

function Main() {
  let request = Struct({ name: Str({ observing: \`the name\` }) });
  $observe(request.name);
}
`);
      const brief = actionTerminal(runtime.start([seeded], () => EMPTY_DIALOG));
      expect(brief.outcome).toBe("poisoned");
      expect(brief.issues).toContainEqual(
        expect.objectContaining({
          kind: "poisoned-traversal",
          reasonCode: "unset-value",
          reason: "Cannot access a field of unset Struct request",
        }),
      );
    });

    it("struct.validation rejects field $unset() and field isUnset() in authored source", () => {
      expect(() =>
        parse(`
"arc";
function Main() {
  let request = Struct({ name: Str() });
  request.name.$unset();
}
`),
      ).toThrow(/\$unset\(\) requires a direct cell target/);
      expect(() =>
        parse(`
"arc";
function Main() {
  let request = Struct({ name: Str() });
  if (request.name.isUnset()) {}
}
`),
      ).toThrow(/isUnset\(\) applies to a whole cell/);
    });

    it("struct.validation rejects field $unset() and field isUnset() in supplied Documents", () => {
      const source = `
"arc";
function Main() {
  let request = Struct({ name: Str() });
  request.$unset();
  if (request.isUnset()) {}
}
`;
      const withFieldUnset = parse(source);
      const unset = withFieldUnset.roots[0]!.statements[0]!;
      if (unset.kind !== "unset")
        throw new Error("expected an unset statement");
      unset.target = ["request", { kind: "literal", value: "name" }];
      expect(validate(withFieldUnset)).toContainEqual(
        expect.objectContaining({ code: "NON_UNSETTABLE_CELL" }),
      );
      expect(() =>
        new Runtime().add("field-unset", withFieldUnset).init(),
      ).toThrow(/NON_UNSETTABLE_CELL/);

      const withFieldIsUnset = parse(source);
      const check = withFieldIsUnset.roots[0]!.statements[1]!;
      if (check.kind !== "if") throw new Error("expected an if statement");
      Object.assign(check, {
        test: {
          kind: "fieldIsUnset",
          field: {
            kind: "field",
            receiver: { kind: "cell", name: "request" },
            path: ["name"],
          },
        },
      });
      expect(validate(withFieldIsUnset)).toContainEqual(
        expect.objectContaining({
          code: "INVALID_EXPRESSION_STRATUM",
          message: expect.stringMatching(/expected a recognized kind/),
        }),
      );
      expect(() =>
        new Runtime().add("field-is-unset", withFieldIsUnset).init(),
      ).toThrow(/expected a recognized kind/);
    });

    it("struct.set replaces a whole Struct or subtree and rejects incomplete candidates without mutation", () => {
      const { runtime, seeded } = startStruct(`
"arc";

function Main() {
  let request = Struct({
    destination: Str(),
    preferences: Struct({ seating: Str(), accessible: Bool() }),
  });
  let missing = Str();
  request.$set({
    destination: "Tokyo",
    preferences: { seating: "aisle", accessible: true },
  });
  request.preferences.$set({ seating: "window", accessible: false });
  $instruct(\`seat \${request.preferences.seating}\`);
  request.preferences.$set({ seating: missing, accessible: true });
}
`);
      const first = startRun(runtime, [seeded], EMPTY_DIALOG);
      expect(first.instructions.map((item) => item.text)).toEqual([
        "seat window",
      ]);
      expect(rootTraversal(first).cells.request).toEqual({
        destination: "Tokyo",
        preferences: { seating: "window", accessible: false },
      });
      const next = runtime.progress(first, {
        move: "proceed",
        instructions: appliedInstructions(first),
      });
      expect(next.issues).toContainEqual(
        expect.objectContaining({
          kind: "poisoned-traversal",
          reasonCode: "invalid-cell-assignment",
        }),
      );
      expect(rootTraversal(next).cells.request).toEqual({
        destination: "Tokyo",
        preferences: { seating: "window", accessible: false },
      });
    });

    it("struct.set stores a deep copy independent of the cells its value was read from", () => {
      const { runtime, seeded } = startStruct(`
"arc";

function Main() {
  let city = Str();
  let home = Struct({ city: Str() });
  let person = Struct({ name: Str(), home: Struct({ city: Str() }) });
  let people = Array(Struct({ name: Str(), home: Struct({ city: Str() }) }));
  city.$set("Osaka");
  home.$set({ city });
  person.$set({ name: "Ada", home });
  people.$set([person, person]);
  person.name.$set("Bea");
  people[0].$set(person);
  city.$set("Kyoto");
  home.city.$set("Nara");
  person.name.$set("Cid");
  person.home.city.$set("Kobe");
  people[1].home.city.$set("Uji");
  $instruct(\`done\`);
}
`);
      const { cells } = rootTraversal(
        startRun(runtime, [seeded], EMPTY_DIALOG),
      );
      expect(cells.city).toBe("Kyoto");
      expect(cells.home).toEqual({ city: "Nara" });
      expect(cells.person).toEqual({ name: "Cid", home: { city: "Kobe" } });
      expect(cells.people).toEqual([
        { name: "Bea", home: { city: "Osaka" } },
        { name: "Ada", home: { city: "Uji" } },
      ]);
    });

    it("struct.set rejects object literals with a missing or undeclared field statically", () => {
      for (const literal of [
        '{ destination: "Tokyo" }',
        '{ destination: "Tokyo", seat: "aisle", extra: 1 }',
        '{ destination: 1, seat: "aisle" }',
      ]) {
        expect(() =>
          parse(`
"arc";
function Main() {
  let request = Struct({ destination: Str(), seat: Str() });
  request.$set(${literal});
}
`),
        ).toThrow(/CELL_VALUE_TYPE/);
      }
    });

    it("struct.empty follows the ordinary cell lifecycle", () => {
      const { runtime, seeded } = startStruct(`
"arc";

function Main() {
  let marker = Struct({});
  let step = Num();
  if (step.isUnset()) {
    step.$set(1);
    if (marker.isUnset()) {
      marker.$set({});
    }
  }
  if (!marker.isUnset()) {
    $instruct(\`set\`);
    marker.$unset();
    $instruct(\`cleared \${marker.isUnset()}\`);
  }
}
`);
      const first = startRun(runtime, [seeded], EMPTY_DIALOG);
      expect(rootTraversal(first).cells.marker).toEqual({});
      expect(first.instructions.map((item) => item.text)).toEqual(["set"]);
      const second = progressBrief(runtime, first, {
        move: "proceed",
        instructions: appliedInstructions(first),
      });
      expect(rootTraversal(second).cells.marker).toBeUndefined();
      expect(second.instructions.map((item) => item.text)).toEqual([
        "cleared true",
      ]);
    });

    it("struct.fields interprets state and length field names by the receiver's declared role", () => {
      const document = parse(`
"arc";

function Main() {
  let order = Struct({ state: Str(), length: Num(), items: Array(Str()) });
  order.$set({ state: "open", length: 3, items: ["a", "b"] });
  $instruct(\`\${order.state} \${order.length} \${order.items.length} \${order["items"][1]}\`);
}
`);
      expect(document.roots[0]!.statements[1]).toMatchObject({
        kind: "instruction",
        template: {
          parts: [
            {
              kind: "expression",
              expression: { kind: "field", path: ["state"] },
            },
            { kind: "text" },
            {
              kind: "expression",
              expression: { kind: "field", path: ["length"] },
            },
            { kind: "text" },
            {
              kind: "expression",
              expression: {
                kind: "arrayLength",
                array: { kind: "field", path: ["items"] },
              },
            },
            { kind: "text" },
            {
              kind: "expression",
              expression: {
                kind: "arrayElementRead",
                array: { kind: "field", path: ["items"] },
              },
            },
          ],
        },
      });
      const runtime = new Runtime().add("struct-roles", document).init();
      const seeded = runtime.newTraversal(arc("struct-roles", "Main"));
      seeded.phase = "entered";
      const brief = startRun(runtime, [seeded], EMPTY_DIALOG);
      expect(brief.instructions.map((item) => item.text)).toEqual([
        "open 3 2 b",
      ]);
    });

    it.each([
      ["an undeclared field read", "$instruct(`${request.missing}`);"],
      ["an undeclared field target", 'request.missing.$set("x");'],
      ["a whole-Struct interpolation", "$instruct(`${request}`);"],
      ["a Struct ordering", "if (request > request) { $instruct(`x`); }"],
      ["a scalar landing", 'request.$set("x");'],
    ])("struct.validation rejects %s", (_case, statement) => {
      expect(() =>
        parse(`
"arc";
function Main() {
  let request = Struct({ name: Str() });
  ${statement}
}
`),
      ).toThrow();
    });

    it("struct.equality compares complete Structs recursively regardless of field order", () => {
      const { runtime, seeded } = startStruct(`
"arc";

function Main() {
  let a = Struct({
    name: Str(),
    tags: Array(Str()),
    prefs: Struct({ seat: Str(), tier: Enum(["a", "b"]) }),
  });
  let b = Struct({
    prefs: Struct({ tier: Str(), seat: Str() }),
    tags: Array(Str()),
    name: Str(),
  });
  let other = Struct({
    name: Str(),
    tags: Array(Str()),
    prefs: Struct({ seat: Str(), tier: Enum(["a", "b"]) }),
  });
  let missing = Struct({
    name: Str(),
    tags: Array(Str()),
    prefs: Struct({ seat: Str(), tier: Enum(["a", "b"]) }),
  });
  let people = Array(Struct({ name: Str(), age: Num() }));
  let copies = Array(Struct({ age: Num(), name: Str() }));
  let result = Str();
  a.$set({ name: "Ada", tags: ["x"], prefs: { seat: "aisle", tier: "a" } });
  b.$set({ tags: ["x"], prefs: { tier: "a", seat: "aisle" }, name: "Ada" });
  other.$set({ name: "Ada", tags: ["y"], prefs: { seat: "aisle", tier: "a" } });
  people.$set([{ name: "Ada", age: 36 }]);
  copies.$set([{ age: 36, name: "Ada" }]);
  result.$set(
    \`\${a == b} \${b == a} \${a == other} \${a != other} \${a == missing} \${a != missing} \${people == copies}\`,
  );
}
`);
      const terminal = actionTerminal(
        runtime.start([seeded], () => EMPTY_DIALOG),
      );
      expect(terminal.outcome).toBe("covered");
      expect(rootTraversal(terminal).cells.result).toBe(
        "true true false true false true true",
      );
    });

    it("struct.equality rejects an ordering at parse", () => {
      expect(() =>
        parse(`
"arc";
function Main() {
  let a = Struct({ x: Str() });
  let b = Struct({ x: Str() });
  if (a < b) {}
}
`),
      ).toThrow(/COMPARISON_VALUE_TYPE/);
    });

    it.each([
      [
        "a missing field",
        'let a = Struct({ x: Str(), y: Str() }); let b = Struct({ x: Str() }); a.$set({ x: "1", y: "2" }); b.$set({ x: "1" });',
      ],
      [
        "a differently typed field",
        'let a = Struct({ x: Str() }); let b = Struct({ x: Num() }); a.$set({ x: "1" }); b.$set({ x: 1 });',
      ],
      [
        "a scalar operand",
        'let a = Struct({ x: Str() }); let b = Str(); a.$set({ x: "1" }); b.$set("1");',
      ],
      [
        "differently shaped elements",
        'let a = Array(Struct({ x: Str() })); let b = Array(Struct({ y: Str() })); a.$set([{ x: "1" }]); b.$set([{ y: "1" }]);',
      ],
    ])("struct.equality compares %s as unequal", (caseName, setup) => {
      const source = `struct-unequal-${caseName}`;
      const runtime = new Runtime()
        .add(
          source,
          parse(`
"arc";
function Main() {
  ${setup}
  let same = Bool();
  let different = Bool();
  same.$set(a == b);
  different.$set(a != b);
}
`),
        )
        .init();
      const seeded = runtime.newTraversal(arc(source, "Main"));
      seeded.phase = "entered";
      expect(
        rootTraversal(startTerminal(runtime, [seeded], EMPTY_DIALOG)).cells,
      ).toMatchObject({ same: false, different: true });
    });

    it("struct.lint counts field writes and observations as reads of their Struct", () => {
      const lint = (body: string) =>
        analyzeDocument(
          parse(`
"arc";
function Main() {
  let s = Struct({ x: Str(), tags: Array(Str()) });
  let items = Array(Str());
  ${body}
}
`),
        )
          .lintIssues.filter((issue) => issue.code.startsWith("read-"))
          .map(({ code, severity }) => ({ code, severity }));

      const record = 's.$set({ x: "a", tags: [] });';
      expect(
        lint(`${record} s.x.$set("known"); $instruct(\`\${s.x}\`);`),
      ).toEqual([]);
      expect(lint('s.x.$set("known"); $instruct(`${s.x}`);')).toEqual([
        { code: "read-without-assignment", severity: "error" },
      ]);
      expect(lint("$observe(s.x);")).toEqual([
        { code: "read-without-assignment", severity: "error" },
      ]);
      expect(
        lint(
          `${record} items.$set(["a"]); items.$map(() => span.result.$set(span.item), s.tags); $instruct(\`\${s.tags}\`);`,
        ),
      ).toEqual([]);
      expect(
        lint(
          'items.$set(["a"]); items.$map(() => span.result.$set(span.item), s.tags);',
        ),
      ).toEqual([{ code: "read-without-assignment", severity: "error" }]);
      expect(lint("$instruct(`${s.x}`);")).toEqual([
        expect.objectContaining({
          code: "read-without-assignment",
          severity: "error",
        }),
      ]);
      expect(lint(`$instruct(\`\${s.x}\`); ${record}`)).toEqual([
        expect.objectContaining({
          code: "read-before-assignment",
          severity: "notice",
        }),
      ]);
    });

    it("struct.declaration observing questions read fields of Structs declared in the same node", () => {
      const { runtime, seeded } = startStruct(`
"arc";

function Main() {
  let topic = Str({ observing: \`more about \${request.name}\` });
  let request = Struct({
    name: Str(),
    detail: Str({ observing: \`details on \${request.name}\` }),
  });
  request.$set({ name: "Ada", detail: "none" });
  $observe(topic);
  $observe(request.detail);
}
`);
      const brief = startRun(runtime, [seeded], EMPTY_DIALOG);
      const topic = singleObservations(brief)[0]!;
      expect(renderSemanticTextForTest(topic.question)).toBe("more about Ada");
      const next = progressBrief(runtime, brief, {
        move: "proceed",
        observations: { [topic.id]: { status: "resolved", value: "music" } },
      });
      const detail = singleObservations(next)[0]!;
      expect(renderSemanticTextForTest(detail.question)).toBe("details on Ada");
    });

    it("struct.declaration validates cell references inside field observing questions", () => {
      expect(() =>
        parse(`
"arc";
function Main() {
  let report = Artifact(\`reports/\${request.name}.md\`);
  let request = Struct({ name: Str() });
}
`),
      ).not.toThrow();
      expect(() =>
        parse(`
"arc";
function Main() {
  let request = Struct({ name: Str({ observing: \`about \${missing}\` }) });
}
`),
      ).toThrow(/UNKNOWN_CELL|missing/);
    });

    function setRequestBrief() {
      const { runtime, seeded } = startStruct();
      const first = startRun(runtime, [seeded], EMPTY_DIALOG);
      const brief = progressBrief(runtime, first, {
        move: "proceed",
        instructions: appliedInstructions(first),
      });
      return { runtime, brief };
    }

    it("struct.persistence round-trips a complete record", () => {
      const { runtime, brief } = setRequestBrief();
      const restored = JSON.parse(
        JSON.stringify(brief.traversals),
      ) as ArcTraversalSet;
      const again = startRun(runtime, restored, EMPTY_DIALOG);
      expect(rootTraversal(again).cells.request).toEqual({
        destination: "Tokyo",
        preferences: { seating: "window", accessible: true },
        tags: [],
      });
    });

    const COMPLETE_REQUEST = {
      destination: "Tokyo",
      preferences: { seating: "aisle", accessible: true },
      tags: [],
    };

    it.each([
      ["an undeclared field", { ...COMPLETE_REQUEST, extra: 1 }],
      ["an invalid field value", { ...COMPLETE_REQUEST, destination: 1 }],
      ["a missing field", { destination: "Tokyo", tags: [] }],
      [
        "a missing nested field",
        { ...COMPLETE_REQUEST, preferences: { seating: "aisle" } },
      ],
      ["an empty record", {}],
    ])("struct.persistence rejects restored state with %s", (_case, state) => {
      const { runtime, brief } = setRequestBrief();
      const restored = JSON.parse(
        JSON.stringify(brief.traversals),
      ) as ArcTraversalSet;
      restored[0]!.cells.request = state;
      expect(() => runtime.start(restored, () => EMPTY_DIALOG)).toThrow(
        /Invalid persisted traversal state/,
      );
    });
  });

  describe("cell.struct-array", () => {
    function startPeople(statements: string) {
      const document = parse(`
"arc";

function Main() {
  let people = Array(Struct({ name: Str({ observing: \`the name\` }), age: Num() }));
  ${statements}
}
`);
      const runtime = new Runtime().add("struct-array-arc", document).init();
      const seeded = runtime.newTraversal(arc("struct-array-arc", "Main"));
      seeded.phase = "entered";
      return { runtime, document, seeded };
    }

    it("struct-array.declaration parses Struct elements for cells, Struct fields, and channels", () => {
      const document = parse(`
"arc";
function Main() {
  let people = Array(Struct({ name: Str() }, { observing: \`a person\` }));
  let team = Struct({ crew: Array(Struct({ name: Str() })) });
  function Child(args = { people: Array(Struct({ name: Str() })) }) {}
}
`);
      const root = document.roots[0]!;
      expect(root.cells[0]).toMatchObject({
        type: "array",
        element: {
          type: "struct",
          fields: { name: { type: "string" } },
          observing: { kind: "template-string" },
        },
      });
      expect(root.cells[1]).toMatchObject({
        type: "struct",
        fields: {
          crew: {
            type: "array",
            element: { type: "struct", fields: { name: { type: "string" } } },
          },
        },
      });
      expect(root.children[0]!.signature!.args.people).toEqual({
        type: "array",
        element: { type: "struct", fields: { name: { type: "string" } } },
      });
    });

    it("struct-array.set lands complete records and replaces element fields in place", () => {
      const { runtime, seeded } = startPeople(`
  people.$set([{ name: "Ann", age: 30 }, { name: "Bo", age: 4 }]);
  people[0].name.$set("Ana");
  people[1].$set({ name: "Bea", age: 5 });
`);
      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);
      expect(rootTraversal(brief).cells.people).toEqual([
        { name: "Ana", age: 30 },
        { name: "Bea", age: 5 },
      ]);
    });

    it.each([
      ["an incomplete record", `people.$set([{ name: "Ann" }]);`],
      [
        "an undeclared field",
        `people.$set([{ name: "Ann", age: 1, extra: 1 }]);`,
      ],
      ["a scalar element", `people.$set(["Ann"]);`],
    ])("struct-array.set rejects %s", (_case, statement) => {
      expect(() => startPeople(statement)).toThrow(/CELL_VALUE_TYPE/);
    });

    it("struct-array.fields reads element fields by index, including nested arrays", () => {
      const document = parse(`
"arc";
function Main() {
  let team = Struct({ crew: Array(Struct({ name: Str(), tags: Array(Str()) })) });
  let i = Num();
  let name = Str();
  let tag = Str();
  let count = Num();
  team.$set({ crew: [{ name: "Ann", tags: ["a"] }, { name: "Bo", tags: ["b", "c"] }] });
  i.$set(1);
  name.$set(team.crew[i].name);
  tag.$set(team.crew[i].tags[1]);
  count.$set(team.crew[0].tags.length);
}
`);
      const runtime = new Runtime()
        .add("struct-array-fields-arc", document)
        .init();
      const seeded = runtime.newTraversal(
        arc("struct-array-fields-arc", "Main"),
      );
      seeded.phase = "entered";
      const cells = rootTraversal(
        startTerminal(runtime, [seeded], EMPTY_DIALOG),
      ).cells;
      expect([cells.name, cells.tag, cells.count]).toEqual(["Bo", "c", 1]);
    });

    it("struct-array.fields reads nested Struct fields through elements and span.item", () => {
      const document = parse(`
"arc";
function Main() {
  let team = Struct({
    lead: Struct({ home: Struct({ city: Str() }) }),
    crew: Array(Struct({ home: Struct({ city: Str() }), pets: Array(Struct({ name: Str() })) })),
  });
  let lead = Str();
  let first = Str();
  let pet = Str();
  let cities = Array(Str());
  team.$set({
    lead: { home: { city: "Oslo" } },
    crew: [{ home: { city: "Rome" }, pets: [{ name: "Rex" }, { name: "Tom" }] }],
  });
  lead.$set(team.lead.home.city);
  first.$set(team.crew[0].home.city);
  pet.$set(team.crew[0].pets[1].name);
  team.crew.$map(() => span.result.$set(span.item.home.city), cities);
}
`);
      const runtime = new Runtime()
        .add("struct-array-nested-arc", document)
        .init();
      const seeded = runtime.newTraversal(
        arc("struct-array-nested-arc", "Main"),
      );
      seeded.phase = "entered";
      const cells = rootTraversal(
        startTerminal(runtime, [seeded], EMPTY_DIALOG),
      ).cells;
      expect({
        lead: cells.lead,
        first: cells.first,
        pet: cells.pet,
        cities: cells.cities,
      }).toEqual({
        lead: "Oslo",
        first: "Rome",
        pet: "Tom",
        cities: ["Rome"],
      });
    });

    it.each([
      ["a nested Struct field", `x.$set(people[0].home.missing);`],
      [
        "a span.item field",
        `people.$map(() => { x.$set(span.item.missing); });`,
      ],
    ])(
      "struct-array.fields rejects an undeclared %s at parse",
      (_case, statement) => {
        const document = `
"arc";
function Main() {
  let people = Array(Struct({ home: Struct({ city: Str() }) }));
  let x = Str();
  ${statement}
}
`;
        expect(() => parse(document)).toThrow(
          /has no declared field "missing"/,
        );
      },
    );

    it("struct-array.fields rejects an undeclared element field at parse", () => {
      expect(() =>
        startPeople(`let x = Str(); x.$set(people[0].missing);`),
      ).toThrow(/has no declared field "missing"/);
    });

    it("struct-array.unset rejects a field target inside an element", () => {
      expect(() =>
        startPeople(
          `people.$set([{ name: "Ann", age: 1 }]); people[0].name.$unset();`,
        ),
      ).toThrow(/\$unset\(\) requires a direct cell target/);
    });

    it("struct-array.observe briefs element field questions and admits only complete records", () => {
      const { runtime, seeded } = startPeople(`$observe(people);`);
      const brief = startRun(runtime, [seeded], EMPTY_DIALOG);
      const observation = singleObservations(brief)[0]!;
      expect(observation.meta).toEqual({
        type: "array",
        element: {
          type: "struct",
          fields: {
            name: { question: "the name", meta: { type: "string" } },
            age: { question: "observe people[].age", meta: { type: "number" } },
          },
        },
      });

      const rejected = progressBrief(runtime, brief, {
        move: "proceed",
        observations: {
          [observation.id]: { status: "resolved", value: [{ name: "Ann" }] },
        },
      });
      expect(rejected.issues).toContainEqual(
        expect.objectContaining({ reasonCode: "observation-incomplete" }),
      );

      const done = progressTerminal(runtime, rejected, {
        move: "proceed",
        observations: {
          [singleObservations(rejected)[0]!.id]: {
            status: "resolved",
            value: [{ name: "Ann", age: 30 }],
          },
        },
      });
      expect(rootTraversal(done).cells.people).toEqual([
        { name: "Ann", age: 30 },
      ]);
    });

    it("struct-array.observe targets one element and one element field with whole current values", () => {
      const { runtime, seeded } = startPeople(`
  people.$set([{ name: "Ann", age: 30 }]);
  $observe(people[0]);
  $observe(people[0].name);
`);
      const brief = startRun(runtime, [seeded], EMPTY_DIALOG);
      const element = singleObservations(brief)[0]!;
      expect(element).toMatchObject({
        cell: "people[0]",
        currentValue: { name: "Ann", age: 30 },
        meta: {
          type: "struct",
          fields: {
            name: { question: "the name", meta: { type: "string" } },
            age: { meta: { type: "number" } },
          },
        },
      });
      expect(element.meta).toEqual({
        type: "struct",
        fields: {
          name: { question: "the name", meta: { type: "string" } },
          age: { question: "observe people[0].age", meta: { type: "number" } },
        },
      });

      const next = progressBrief(runtime, brief, {
        move: "proceed",
        observations: {
          [element.id]: { status: "resolved", value: { name: "Bea", age: 30 } },
        },
      });
      const field = singleObservations(next)[0]!;
      expect(field).toMatchObject({
        cell: "people[0].name",
        question: "the name",
        currentValue: "Bea",
      });

      const done = progressTerminal(runtime, next, {
        move: "proceed",
        observations: { [field.id]: { status: "resolved", value: "Cy" } },
      });
      expect(rootTraversal(done).cells.people).toEqual([
        { name: "Cy", age: 30 },
      ]);
    });

    it("struct-array.persistence rejects an incomplete restored element", () => {
      const { runtime, seeded, document } = startPeople(
        `people.$set([{ name: "Ann", age: 1 }]); $instruct(\`wait\`);`,
      );
      const brief = startRun(runtime, [seeded], EMPTY_DIALOG);
      const restored = JSON.parse(
        JSON.stringify(brief.traversals),
      ) as ArcTraversalSet;
      const fresh = new Runtime().add("struct-array-arc", document).init();
      const resumed = startRun(fresh, restored, EMPTY_DIALOG);
      expect(rootTraversal(resumed).cells.people).toEqual([
        { name: "Ann", age: 1 },
      ]);
      restored[0]!.cells.people = [{ name: "Ann" }];
      expect(() => fresh.start(restored, () => EMPTY_DIALOG)).toThrow(
        /Invalid persisted traversal state/,
      );
    });
  });
});

describe("Union cells and observation", () => {
  function unionRun(body: string) {
    const source = "union-cells";
    const runtime = new Runtime()
      .add(
        source,
        parse(`"arc"; function Main() { ${body} $instruct(\`done\`); }`),
      )
      .init();
    const seeded = runtime.newTraversal(arc(source, "Main"));
    seeded.phase = "entered";
    return { runtime, seeded };
  }

  it("union.cells replace members unset and admit one-time writes by the current value", () => {
    const { runtime, seeded } = unionRun(`
      let choice = Union([Num(), Enum(["none"])]); let number = Num(); let text = Str(); let unset = Bool();
      choice.$set(9); number.$set(choice); choice.$set("none"); text.$set(choice); choice.$unset(); unset.$set(choice.isUnset()); choice.$set(10);
    `);
    expect(
      rootTraversal(startRun(runtime, [seeded], EMPTY_DIALOG)).cells,
    ).toMatchObject({ choice: 10, number: 9, text: "none", unset: true });
    const invalid = unionRun(
      `let choice = Union([Num(), Enum(["none"])]); let number = Num(); choice.$set("none"); number.$set(choice);`,
    );
    invalid.seeded.cells.number = 7;
    const terminal = startTerminal(
      invalid.runtime,
      [invalid.seeded],
      EMPTY_DIALOG,
    );
    expect(rootTraversal(terminal).cells.number).toBe(7);
    expect(terminal.issues.length).toBeGreaterThan(0);
  });

  it("union.cells preserve fixed container siblings and reject failed targets before evaluating the RHS", () => {
    const { runtime, seeded } = unionRun(`
      let record = Struct({ hour: Union([Num(), Str()]), sibling: Bool() });
      let list = Array(Union([Num(), Str()])); let length = Num();
      record.$set({ hour: 9, sibling: true }); record.hour.$set("none");
      list.$set([9, "none"]); list[0].$set("changed"); length.$set(list.length);
    `);
    expect(
      rootTraversal(startRun(runtime, [seeded], EMPTY_DIALOG)).cells,
    ).toMatchObject({
      record: { hour: "none", sibling: true },
      list: ["changed", "none"],
      length: 2,
    });
    const invalid = unionRun(
      `let record = Struct({ hour: Union([Bool(), Num()]) }); record.hour.$set(judge(\`should not run\`));`,
    );
    const terminal = startTerminal(
      invalid.runtime,
      [invalid.seeded],
      EMPTY_DIALOG,
    );
    expect(terminal.issues).toContainEqual(
      expect.objectContaining({ reasonCode: "unset-value" }),
    );
    expect("judgments" in terminal).toBe(false);
  });

  it("union.observation uses one question and admits later refined alternatives without changing writes", () => {
    const { runtime, seeded } = unionRun(`
      let choice = Union([
        RangedInt(1, 5),
        Num({ observeAs: { kind: "number", min: 10, max: 20 } }),
        Enum(["none"])
      ], { observing: "choice" });
      choice.$set(50); $observe(choice, "override");
    `);
    const first = startRun(runtime, [seeded], EMPTY_DIALOG);
    const observation = singleObservations(first)[0]!;
    expect(observation).toMatchObject({
      question: "override",
      currentValue: 50,
    });
    expect(observation.meta).toEqual({
      type: "union",
      members: [
        { type: "rangedInt", min: 1, max: 5 },
        { type: "number", min: 10, max: 20 },
        { type: "enum", values: ["none"] },
      ],
    });
    const rejected = progressBrief(runtime, first, {
      move: "proceed",
      observations: { [observation.id]: { status: "resolved", value: 7 } },
    });
    expect(rootTraversal(rejected).cells.choice).toBe(50);
    expect(rejected.observations).toHaveLength(1);
    const accepted = progressBrief(runtime, rejected, {
      move: "proceed",
      observations: { [observation.id]: { status: "resolved", value: 12.5 } },
    });
    expect(rootTraversal(accepted).cells.choice).toBe(12.5);
    expect(accepted.observations).toHaveLength(0);
  });

  it("union.observation reports the fault of the only member with the value's carrier type", () => {
    const { runtime, seeded } = unionRun(`
      let choice = Union([RangedInt(1, 5), Enum(["none"])], { observing: "choice" });
      $observe(choice);
    `);
    const first = startRun(runtime, [seeded], EMPTY_DIALOG);
    const id = first.observations[0]!.id;
    const reasonFor = (value: number | boolean) =>
      progressBrief(runtime, first, {
        move: "proceed",
        observations: { [id]: { status: "resolved", value } },
      }).issues[0];
    expect(reasonFor(9)).toMatchObject({ reasonCode: "observation-range" });
    expect(reasonFor(true)).toMatchObject({ reasonCode: "observation-type" });
  });

  it("union.observation unknown preserves values and observe-or-ask keeps waiting for an explicit answer", () => {
    for (const action of ["$observe", "$observeOrAsk"]) {
      const { runtime, seeded } = unionRun(
        `let choice = Union([Num(), Enum(["none"])]); choice.$set(9); ${action}(choice);`,
      );
      const first = startRun(runtime, [seeded], EMPTY_DIALOG);
      const next = progressBrief(runtime, first, {
        move: "proceed",
        observations: { [first.observations[0]!.id]: { status: "unknown" } },
      });
      expect(rootTraversal(next).cells.choice).toBe(9);
      expect(next.observations).toHaveLength(action === "$observe" ? 0 : 1);
      if (action === "$observeOrAsk") {
        const accepted = progressBrief(runtime, next, {
          move: "proceed",
          observations: {
            [next.observations[0]!.id]: { status: "resolved", value: "none" },
          },
        });
        expect(rootTraversal(accepted).cells.choice).toBe("none");
      }
    }
  });

  it("union.observation groups remain atomic across unknown and inadmissible complete-container outcomes", () => {
    const { runtime, seeded } = unionRun(`
      let choice = Union([Num(), Enum(["none"])]);
      let record = Struct({ hours: Array(Union([Num(), Enum(["none"])])) });
      choice.$set(9); record.$set({ hours: [9] }); $observeOrAsk({ choice, record });
    `);
    let brief = startRun(runtime, [seeded], EMPTY_DIALOG);
    const group = brief.observations[0]!;
    expect(group.kind).toBe("observation-group");
    const outcomes: ObservationReport[] = [
      { status: "unknown" },
      { status: "resolved", value: { hours: [true] } },
      { status: "resolved", value: {} },
    ];
    for (const record of outcomes) {
      brief = progressBrief(runtime, brief, {
        move: "proceed",
        observations: {
          [group.id]: {
            fields: {
              choice: { status: "resolved", value: "none" },
              record,
            },
          },
        },
      });
      expect(rootTraversal(brief).cells).toMatchObject({
        choice: 9,
        record: { hours: [9] },
      });
      expect(brief.observations).toHaveLength(1);
    }
    const accepted = progressBrief(runtime, brief, {
      move: "proceed",
      observations: {
        [group.id]: {
          fields: {
            choice: { status: "resolved", value: "none" },
            record: { status: "resolved", value: { hours: [9, "none"] } },
          },
        },
      },
    });
    expect(rootTraversal(accepted).cells).toMatchObject({
      choice: "none",
      record: { hours: [9, "none"] },
    });
    expect(accepted.observations).toHaveLength(0);
  });
});

it("cell.array-read records the array and index read by a decorated write and observation", () => {
  for (const use of ['items[slot].$set("x");', "$observe(items[slot]);"]) {
    const document = parse(
      `"arc"; function Main() {let items = Array(Str()); let slot = Num(); ${use}}`,
    );
    const plan = analyzeDocument(document)
      .rewalkPlan.bySeg.get(document.roots[0]!)
      ?.get(nodeSegKey("body"));
    expect(plan?.cells.slice().sort()).toEqual(["items", "slot"]);
  }
});

it("cell.array-values clones a composite element when replacing an existing element", () => {
  const runtime = new Runtime()
    .add(
      "owned-element",
      parse(`"arc"; function Main() {
    let items = Array(Struct({ name: Str() })); let replacement = Struct({name: Str()});
    items.$set([{name:"old"},{name:"sibling"}]); replacement.$set({name:"new"}); items[0].$set(replacement); $instruct("inspect");
  }`),
    )
    .init();
  const seeded = runtime.newTraversal(arc("owned-element", "Main"));
  seeded.phase = "entered";
  const brief = startRun(runtime, [seeded], EMPTY_DIALOG);
  const { items, replacement } = rootTraversal(brief).cells;
  expect(items).toEqual([{ name: "new" }, { name: "sibling" }]);
  expect(Array.isArray(items) && items[0]).not.toBe(replacement);
});
