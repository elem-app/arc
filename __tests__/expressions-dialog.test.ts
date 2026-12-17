/**
 * Behavior tests for the Expressions and Dialog area (`expr.*`, `dialog.*`,
 * and `cursor.*` entries in specs/testing.md).
 *
 * Ported from `parser.test.ts` and `runtime.test.ts` per the coverage
 * manifest. Every case feeds a deterministic Arc source string and injects
 * semantic results through reports, so there is no nondeterminism.
 */
import { describe, expect, it } from "vitest";

import { analyzeDocument, parse, validate } from "../src/parser/index.js";
import { Runtime } from "../src/runtime/index.js";
import type {
  ArcTraversalSet,
  Dialog,
  ElementId,
  HostCall,
  SourceRange,
} from "../src/types/index.js";
import { nodeSegKey } from "../src/types/index.js";
import {
  appliedInstructions,
  arc,
  EMPTY_DIALOG,
  progressBrief,
  progressTerminal,
  rootTraversal,
  startRun,
  startTerminal,
} from "./helpers.js";

describe("expressions and dialog", () => {
  describe("expr.value-positions", () => {
    it("parses local value expressions across expression-bearing positions", () => {
      const document = parse(`
"arc";

import Score from "host:scorer";
import Memoir from "host:memoir";

function Main() {
  let roll = Num();
  let score = Num();

  this.trigger = () => {
    if (roll > 10 ? true : false) {
      return roll > 10 ? true : false;
    }
    return false;
  };

  roll.$set(12);
  score.$set(Score.score(roll > 10 ? "boost" : "plain"));

  if (roll > 10 ? true : false) {
    $instruct(\`Mode: \${roll > 10 ? "boost" : "plain"}\`);  }

  this.effects = () => {
    if (roll > 10 ? true : false) {
      Memoir.facts.$apply({
        label: roll > 10 ? "boost" : "plain",
      });
    }
  };
}
`);

      const root = document.roots[0]!;
      expect(root.trigger?.[0]).toMatchObject({
        kind: "if",
        test: { kind: "conditional" },
        consequent: [{ kind: "return", value: { kind: "conditional" } }],
      });
      expect(root.statements[1]).toMatchObject({
        kind: "set",
        value: {
          kind: "host-call",
          arguments: [{ kind: "value", value: { kind: "conditional" } }],
        },
      });
      const actionBranch = root.statements[2];
      expect(actionBranch).toMatchObject({
        kind: "if",
        test: { kind: "conditional" },
      });
      if (
        actionBranch?.kind !== "if" ||
        actionBranch.consequent[0]?.kind !== "instruction"
      ) {
        throw new Error("expected instruction inside action branch");
      }
      const template = actionBranch.consequent[0].template;
      if (template.kind !== "template-string") {
        throw new Error("expected template string instruction");
      }
      expect(template.parts).toEqual([
        { kind: "text", value: "Mode: " },
        {
          kind: "expression",
          expression: expect.objectContaining({ kind: "conditional" }),
        },
      ]);
      expect(root.effects?.[0]).toMatchObject({
        kind: "if",
        test: { kind: "conditional" },
        consequent: [
          {
            kind: "host-call",
            arguments: [
              {
                kind: "object",
                value: {
                  label: { kind: "value", value: { kind: "conditional" } },
                },
              },
            ],
          },
        ],
      });
    });

    it("differential read-coverage: the static plan covers reads nested under every expression kind", () => {
      // Child buries unique reads under logical/binary, unary, conditional,
      // regexTest, and Artifact-construction subtrees. This fails the moment the
      // collector stops descending into any one of them. A dropped read is a
      // correctness bug (the enclosing SEG would under-rewalk), not a perf miss.
      const document = parse(`
"arc";

function Main() {
  let ready = Bool();
  let topic = Enum(["unknown", "metal"]);
  let level = Num();

  $enter(Child, {
    args: { ready },
    returns: { topic },
  });

  function Child(args = { ready: Bool() }, returns = { topic: Enum(["unknown", "metal"]) }) {
    let flag = Bool();
    let pick = Bool();
    let lhs = Bool();
    let rhs = Bool();
    let label = Str();
    let inspected = Union([Num(), Str()]);
    let artifactPath = Str();
    let artifact = Artifact("initial.md");

    if (args.ready == true && returns.topic == "metal") {
      $instruct(\`logical over channels\`);
    }
    if (inspected.satisfies(Num())) { $instruct("numeric"); }
    if (!flag) {
      $instruct(\`unary\`);
    }
    if (pick == true ? lhs == true : rhs == true) {
      $instruct(\`conditional\`);
    }
    if (/metal/i.test(label)) {
      $instruct(\`regexTest\`);
    }
    artifact.$set(Artifact(\`docs/\${artifactPath}.md\`));
    if (level >= 5 || Sibling.state == State.COVERED) {
      $instruct(\`binary and node-state\`);
    }
  }

  function Sibling() {
    $instruct(\`sibling\`);
  }
}
`);
      const plan = analyzeDocument(document).rewalkPlan;
      const childNode = document.roots[0]!.children.find(
        (child) => child.identifier === "Child",
      )!;
      const readSet = plan.bySeg.get(childNode)!.get(nodeSegKey("body"))!;

      // unary `flag`; conditional `pick`/`lhs`/`rhs`; regexTest `label`;
      // Artifact path `artifactPath`; binary `level` — every nested read must
      // surface, and the length bound rejects either a dropped or spurious read.
      expect(readSet.cells).toEqual(
        expect.arrayContaining([
          "flag",
          "pick",
          "lhs",
          "rhs",
          "label",
          "artifactPath",
          "inspected",
          "level",
        ]),
      );
      expect(readSet.cells).toHaveLength(8);
      expect(readSet.nodeIdentifiers).toContain("Sibling");
      expect(readSet.channels).toContainEqual({
        namespace: "args",
        key: "ready",
      });
      expect(readSet.channels).toContainEqual({
        namespace: "returns",
        key: "topic",
      });
      expect(readSet.channels).toHaveLength(2);
    });

    it("artifact.construct reports the nested briefable expression location", () => {
      const document = parse(`
"arc";
import Store from "host:store";
function Main() {
  let accepted = Bool();
  accepted.$set(Store.accept(Artifact("literal.md")));
}
`);
      const statement = document.roots[0]!.statements[0]!;
      if (statement.kind !== "set" || statement.value.kind !== "host-call") {
        throw new Error("expected host-call set value");
      }
      const argument = statement.value.arguments[0];
      if (argument?.kind !== "value" || argument.value.kind !== "artifact") {
        throw new Error("expected Artifact host argument");
      }
      const nestedLoc: SourceRange = {
        start: { line: 50, column: 7 },
        end: { line: 50, column: 19 },
      };
      const nested: HostCall = {
        id: statement.value.id.replace(/~0$/, "~1") as ElementId,
        kind: "host-call",
        module: "store",
        target: [],
        operation: "path",
        arguments: [],
        loc: nestedLoc,
      };
      argument.value.path = {
        kind: "template-string",
        parts: [{ kind: "expression", expression: nested }],
      };

      expect(validate(document)).toContainEqual(
        expect.objectContaining({ code: "HOST_CALL_ARGUMENT", loc: nestedLoc }),
      );
    });

    it("artifact.construct preserves bare-boolean linting inside path templates", () => {
      const lintCodes = (pathExpression: string) =>
        analyzeDocument(
          parse(`
"arc";
function Main() {
  let ready = Bool();
  let artifact = Artifact("initial.md");
  artifact.$set(Artifact(\`${pathExpression}\`));
}
`),
        ).lintIssues.map((issue) => issue.code);

      expect(lintCodes('${ready ? "yes" : "no"}.md')).toContain(
        "bare-cell-boolean",
      );
      expect(lintCodes("${ready}.md")).not.toContain("bare-cell-boolean");
    });
  });

  describe("expr.regex", () => {
    // Also proves dialog.last-user-message: the regex evaluates against the
    // most recent user turn of the supplied dialog.
    it("evaluates regexTest expressions at runtime", () => {
      const document = parse(`
"arc";

function Main() {
  if (/metal/i.test(Dialog.lastUserMessage)) {
    $instruct(\`matched\`);  }
  if (/jazz/.test(Dialog.lastUserMessage)) {
    $instruct(\`no match\`);  }
}
`);
      const runtime = new Runtime().add("regex-arc", document).init();
      const seeded = runtime.newTraversal(arc("regex-arc", "Main"));
      seeded.phase = "entered";
      const brief = startRun(runtime, [seeded], {
        cursor: { user: 2, self: 1 },
        lastTurns: [
          { role: "user", message: "jazz" },
          { role: "user", message: "I love Metal" },
          { role: "self", message: "jazz" },
        ],
      });

      expect(brief.instructions.map((item) => item.text)).toEqual(["matched"]);
    });
  });

  describe("dialog.participants", () => {
    it("lowers Dialog participant accessors and shorthands to the same semantic references", () => {
      const document = parse(`
"arc";

function Main() {
  $instruct(\`Address \${Dialog.user} like \${user}; respond as \${Dialog.self} like \${self}.\`);
}
`);
      const runtime = new Runtime()
        .add("dialog-participants-arc", document)
        .init();
      const seeded = runtime.newTraversal(
        arc("dialog-participants-arc", "Main"),
      );
      seeded.phase = "entered";

      const brief = startRun(runtime, [seeded], EMPTY_DIALOG);

      expect(brief.instructions[0]?.text).toEqual([
        { kind: "text", value: "Address " },
        { kind: "entity", name: "user" },
        { kind: "text", value: " like " },
        { kind: "entity", name: "user" },
        { kind: "text", value: "; respond as " },
        { kind: "entity", name: "self" },
        { kind: "text", value: " like " },
        { kind: "entity", name: "self" },
        { kind: "text", value: "." },
      ]);
    });
  });

  describe("expr.template-value", () => {
    it("parses template literals in value positions as value strings", () => {
      const document = parse(`
"arc";

function Main() {
  let note = Str();
  note.$set(\`haha\`);
}
`);

      expect(document.roots[0]?.statements[0]).toMatchObject({
        kind: "set",
        target: ["note"],
        value: {
          kind: "template-string",
          parts: [{ kind: "text", value: "haha" }],
        },
      });
    });

    it("rejects semantic-only template interpolations in value positions", () => {
      expect(() =>
        parse(`
"arc";

function Main() {
  let note = Str();
  note.$set(\`\${user}\`);
}
`),
      ).toThrow(/semantic-only interpolation in value position/);

      expect(() =>
        parse(`
"arc";

function Main() {
  let note = Str();
  note.$set(\`\${Dialog.user}\`);
}
`),
      ).toThrow(/semantic-only interpolation in value position/);

      expect(() =>
        parse(`
"arc";

function Main() {
  let note = Str();
  note.$set(\`\${Dialog.self}\`);
}
`),
      ).toThrow(/semantic-only interpolation in value position/);

      expect(() =>
        parse(`
"arc";

function Main() {
  let note = Str();
  note.$set(\`\${self}\`);
}
`),
      ).toThrow(/semantic-only interpolation in value position/);

      expect(() =>
        parse(`
"arc";

import Audience from "host:audience";

function Main() {
  let note = Str();
  note.$set(\`\${Audience.reviewer}\`);
}
`),
      ).toThrow(/semantic-only interpolation in value position/);
    });

    it("renders value-position template literals for set() values", () => {
      const document = parse(`
"arc";

function Main() {
  let topic = Str();
  let note = Str();
  let summary = Str();

  topic.$set("pricing");
  note.$set(\`haha\`);
  summary.$set(\`topic-\${topic}\`);
}
`);

      const runtime = new Runtime()
        .add("value-string-set-arc", document)
        .init();
      const seeded = runtime.newTraversal(arc("value-string-set-arc", "Main"));
      seeded.phase = "entered";

      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      expect(rootTraversal(brief).phase).toBe("completed");
      expect(rootTraversal(brief).cells.note).toBe("haha");
      expect(rootTraversal(brief).cells.summary).toBe("topic-pricing");
    });
  });

  describe("dialog.last-turns", () => {
    it("returns the requested visible turns as ordered role and message structs", () => {
      const document = parse(`"arc";
function Main() {
  let recent = Array(Struct({ role: Enum(["self", "user"]), message: Str() }));
  let all = Array(Struct({ role: Enum(["self", "user"]), message: Str() }));
  let none = Array(Struct({ role: Enum(["self", "user"]), message: Str() }));
  let first = Str();
  recent.$set(Dialog.lastTurns(2));
  all.$set(Dialog.lastTurns(10));
  none.$set(Dialog.lastTurns(0));
  first.$set(recent[0].message);
}`);
      const runtime = new Runtime().add("ordered-turns", document).init();
      const seeded = runtime.newTraversal(arc("ordered-turns", "Main"));
      seeded.phase = "entered";
      const dialog: Dialog = {
        cursor: { user: 2, self: 1 },
        lastTurns: [
          { role: "user", message: "first" },
          { role: "self", message: "line one\nuser: still self" },
          { role: "user", message: "last" },
        ],
      };
      const done = startTerminal(runtime, [seeded], dialog);
      expect(done.issues).toEqual([]);
      expect(rootTraversal(done).cells).toMatchObject({
        recent: dialog.lastTurns.slice(1),
        all: dialog.lastTurns,
        none: [],
        first: "line one\nuser: still self",
      });
    });

    it("rejects a turn array as a regex target without formatting", () => {
      expect(() =>
        parse(`"arc"; function Main() {
          if (/hello/.test(Dialog.lastTurns(1))) { $instruct("hello"); }
        }`),
      ).toThrow(/REGEX_TARGET_TYPE/);
    });

    it("accepts Dialog snapshot globals in authored expressions", () => {
      const document = parse(`
"arc";
function Main() {
  if (/music/i.test(Dialog.lastUserMessage)) {
    $instruct(\`hi\`);  }
  if (Dialog.lastTurns(2) != []) {
    $instruct(\`there\`);  }
  let startedAt = Dialog.Cursor();
  startedAt.$set(Dialog.cursor);
}
`);

      const first = document.roots[0]?.statements[0];
      const second = document.roots[0]?.statements[1];

      expect(first).toMatchObject({
        kind: "if",
        test: {
          kind: "regexTest",
          target: { kind: "scope", name: "lastUserMessage" },
        },
      });
      expect(second).toMatchObject({
        kind: "if",
        test: {
          kind: "comparison",
          left: { kind: "scope", name: "lastTurns", count: 2 },
        },
      });
      expect(document.roots[0]?.cells[0]).toMatchObject({
        name: "startedAt",
        type: "dialogCursor",
      });
      expect(document.roots[0]?.statements[2]).toMatchObject({
        kind: "set",
        target: ["startedAt"],
        value: { kind: "dialogCursor" },
      });
    });
  });

  describe("dialog.replan", () => {
    it("replans against the refreshed action dialog", () => {
      // The observation write reaches a new read after the host refreshes history.
      const document = parse(`
"arc";

function Main() {
  let topic = Str();
  topic.observing = \`what topic\`;

  $observe(topic);
  if (/later/i.test(Dialog.lastUserMessage)) {
    $instruct(\`second\`);  }
}
`);
      const runtime = new Runtime().add("dialog-arc", document).init();
      const seeded = runtime.newTraversal(arc("dialog-arc", "Main"));
      seeded.phase = "entered";

      const firstDialog: Dialog = {
        cursor: { user: 0, self: 0 },
        lastTurns: [{ role: "user", message: "hello" }],
      };
      const secondDialog: Dialog = {
        cursor: { user: 0, self: 0 },
        lastTurns: [{ role: "user", message: "later now" }],
      };

      let currentDialog: Dialog = firstDialog;
      const brief = startRun(runtime, [seeded], () => currentDialog);
      expect(brief.observations).toHaveLength(1);

      currentDialog = secondDialog;
      const nextBrief = progressBrief(runtime, brief, {
        move: "proceed",
        observations: {
          [brief.observations[0]!.id]: { status: "resolved", value: "x" },
        },
      });

      expect(nextBrief.instructions.map((item) => item.text)).toEqual([
        "second",
      ]);
    });
  });

  describe("cursor.snapshot", () => {
    it("rejects unknown Dialog cell types and arbitrary Dialog calls", () => {
      expect(() =>
        parse(`
"arc";
function Main() {
  let cursor = Dialog.Handle();
}
`),
      ).toThrow(/Unsupported Dialog cell type: Handle/);

      expect(() =>
        parse(`
"arc";
function Main() {
  let startedAt = Dialog.Cursor();
  startedAt.$set(Dialog.someHostCall());
}
`),
      ).toThrow(/Unsupported value expression: CallExpression/);
    });
  });

  describe("cursor.diffs", () => {
    it("accepts cursor turn-difference methods as local expressions", () => {
      const document = parse(`
"arc";
function Main() {
  let startedAt = Dialog.Cursor();
  let endedAt = Dialog.Cursor();
  startedAt.$set(Dialog.cursor);

  if (Dialog.cursor.userTurnsSince(startedAt) >= 10) {
    $instruct(\`pivot\`);  }
  if (Dialog.cursor.selfTurnsSince(startedAt) >= 1) {
    $instruct(\`wait\`);  }
  if (endedAt.totalTurnsSince(startedAt) >= 11) {
    $instruct(\`done\`);  }
}
`);

      const first = document.roots[0]?.statements[0];
      const second = document.roots[0]?.statements[1];
      const third = document.roots[0]?.statements[2];
      const fourth = document.roots[0]?.statements[3];

      expect(first).toMatchObject({
        kind: "set",
        value: { kind: "dialogCursor" },
      });
      expect(second).toMatchObject({
        kind: "if",
        test: {
          kind: "comparison",
          left: {
            kind: "dialogTurnsSince",
            metric: "user",
            receiver: { kind: "dialogCursor" },
            baseline: { kind: "cell", name: "startedAt" },
          },
        },
      });
      expect(third).toMatchObject({
        kind: "if",
        test: {
          kind: "comparison",
          left: {
            kind: "dialogTurnsSince",
            metric: "self",
            receiver: { kind: "dialogCursor" },
          },
        },
      });
      expect(fourth).toMatchObject({
        kind: "if",
        test: {
          kind: "comparison",
          left: {
            kind: "dialogTurnsSince",
            metric: "total",
            receiver: { kind: "cell", name: "endedAt" },
            baseline: { kind: "cell", name: "startedAt" },
          },
        },
      });
    });

    it("rejects cursor turn-difference calls with the wrong argument count", () => {
      expect(() =>
        parse(`
"arc";
function Main() {
  let startedAt = Dialog.Cursor();
  startedAt.$set(Dialog.cursor);
  if (Dialog.cursor.totalTurnsSince() >= 1) {
    $instruct(\`pivot\`);  }
}
`),
      ).toThrow(/accepts exactly one cursor/);

      expect(() =>
        parse(`
"arc";
function Main() {
  let startedAt = Dialog.Cursor();
  let endedAt = Dialog.Cursor();
  startedAt.$set(Dialog.cursor);
  endedAt.$set(Dialog.cursor);
  if (Dialog.cursor.totalTurnsSince(startedAt, endedAt) >= 1) {
    $instruct(\`pivot\`);  }
}
`),
      ).toThrow(/accepts exactly one cursor/);
    });

    it("computes a signed difference between two stored cursors", () => {
      const document = parse(`
"arc";

function Main() {
  let startedAt = Dialog.Cursor();
  let endedAt = Dialog.Cursor();
  startedAt.$set(Dialog.cursor);

  $instruct(\`first\`);
  endedAt.$set(Dialog.cursor);

  if (startedAt.userTurnsSince(endedAt) < 0) {
    $instruct(\`negative confirmed\`);
  }
}
`);

      const runtime = new Runtime().add("dialog-signed-arc", document).init();
      const seeded = runtime.newTraversal(arc("dialog-signed-arc", "Main"));
      seeded.phase = "entered";

      let currentDialog: Dialog = {
        cursor: { user: 0, self: 0 },
        lastTurns: [],
      };
      const first = startRun(runtime, [seeded], () => currentDialog);
      expect(first.instructions.map((item) => item.text)).toEqual(["first"]);

      // The live cursor advances before the report; endedAt snapshots the later
      // coordinate (2,0), so startedAt - endedAt is a negative signed difference
      // and the gated branch emits.
      currentDialog = { cursor: { user: 2, self: 0 }, lastTurns: [] };
      const second = progressBrief(runtime, first, {
        move: "proceed",
        instructions: appliedInstructions(first),
      });
      expect(rootTraversal(second).cells.endedAt).toEqual({
        user: 2,
        self: 0,
      });
      expect(second.instructions.map((item) => item.text)).toEqual([
        "negative confirmed",
      ]);
    });
  });

  describe("cursor.validity", () => {
    it("poisons traversal when the live Dialog.cursor moves backwards from a baseline", () => {
      const document = parse(`
"arc";

function Main() {
  let baseline = Dialog.Cursor();
  let topic = Str();
  topic.observing = \`what topic\`;
  baseline.$set(Dialog.cursor);

  $observe(topic);
  if (Dialog.cursor.totalTurnsSince(baseline) > 0) {
    $instruct(\`second\`);
  }
}
`);

      const runtime = new Runtime()
        .add("dialog-backwards-arc", document)
        .init();
      const seeded = runtime.newTraversal(arc("dialog-backwards-arc", "Main"));
      seeded.phase = "entered";

      let currentDialog: Dialog = {
        cursor: { user: 3, self: 0 },
        lastTurns: [],
      };
      const first = startRun(runtime, [seeded], () => currentDialog);
      expect(first.observations).toHaveLength(1);

      // The host supplies a cursor smaller than the snapshotted baseline; the
      // observation write rewalks the body, and the fresh live receiver must
      // reject the backwards movement rather than count negatively.
      currentDialog = { cursor: { user: 1, self: 0 }, lastTurns: [] };
      const second = progressTerminal(runtime, first, {
        move: "proceed",
        observations: {
          [first.observations[0]!.id]: { status: "resolved", value: "x" },
        },
      });
      expect(rootTraversal(second).phase).toBe("poisoned");
      expect(second.issues).toEqual([
        expect.objectContaining({
          kind: "poisoned-traversal",
          reasonCode: "cursor-moved-backwards",
          reason: expect.stringContaining("moved backwards"),
        }),
      ]);
    });

    it("poisons traversal when a stored cursor is ahead of the live Dialog.cursor baseline", () => {
      const document = parse(`
"arc";

function Main() {
  let snapshot = Dialog.Cursor();
  let topic = Str();
  topic.observing = \`what topic\`;
  snapshot.$set(Dialog.cursor);

  $observe(topic);
  if (snapshot.totalTurnsSince(Dialog.cursor) < 0) {
    $instruct(\`second\`);
  }
}
`);

      const runtime = new Runtime()
        .add("dialog-baseline-backwards-arc", document)
        .init();
      const seeded = runtime.newTraversal(
        arc("dialog-baseline-backwards-arc", "Main"),
      );
      seeded.phase = "entered";

      let currentDialog: Dialog = {
        cursor: { user: 3, self: 0 },
        lastTurns: [],
      };
      const first = startRun(runtime, [seeded], () => currentDialog);
      expect(first.observations).toHaveLength(1);

      // The frozen snapshot {3,0} ends up ahead of the smaller live cursor {1,0},
      // so `snapshot - Dialog.cursor` is positive — the observation write rewalks
      // the body, and the fresh live baseline moved backwards and must reject
      // rather than return a positive count.
      currentDialog = { cursor: { user: 1, self: 0 }, lastTurns: [] };
      const second = progressTerminal(runtime, first, {
        move: "proceed",
        observations: {
          [first.observations[0]!.id]: { status: "resolved", value: "x" },
        },
      });
      expect(rootTraversal(second).phase).toBe("poisoned");
      expect(second.issues).toEqual([
        expect.objectContaining({
          kind: "poisoned-traversal",
          reasonCode: "cursor-moved-backwards",
          reason: expect.stringContaining("moved backwards"),
        }),
      ]);
    });

    it("poisons traversal for invalid current cursor shapes", () => {
      const invalidCurrent = parse(`
"arc";

function Main() {
  let startedAt = Dialog.Cursor();
  startedAt.$set(Dialog.cursor);
}
`);
      const invalidCursors = [
        { user: -1, self: 0 },
        { user: 1.5, self: 0 },
        { user: Number.MAX_SAFE_INTEGER + 1, self: 0 },
        { user: 1 },
        "cursor",
      ];

      invalidCursors.forEach((cursor, index) => {
        const runtime = new Runtime()
          .add(`dialog-invalid-cursor-arc-${index}`, invalidCurrent)
          .init();
        const seeded = runtime.newTraversal(
          arc(`dialog-invalid-cursor-arc-${index}`, "Main"),
        );
        seeded.phase = "entered";
        const invalid = startTerminal(runtime, [seeded], {
          cursor,
          lastTurns: [],
        } as unknown as Dialog);
        expect(rootTraversal(invalid).phase).toBe("poisoned");
        expect(invalid.issues).toEqual([
          expect.objectContaining({
            kind: "poisoned-traversal",
            reasonCode: "invalid-dialog-cursor",
            reason: expect.stringContaining("must be a valid Dialog cursor"),
          }),
        ]);
      });
    });

    it("poisons traversal when cursor.*TurnsSince receives a non-cursor", () => {
      const document = parse(`
"arc";

function Main() {
  let startedAt = Num();
  startedAt.$set(1);
  if (Dialog.cursor.totalTurnsSince(startedAt) > 0) {
    $instruct(\`pivot\`);  }
}
`);

      const runtime = new Runtime()
        .add("dialog-non-cursor-since-arc", document)
        .init();
      const seeded = runtime.newTraversal(
        arc("dialog-non-cursor-since-arc", "Main"),
      );
      seeded.phase = "entered";
      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      expect(rootTraversal(brief).phase).toBe("poisoned");
      expect(brief.issues).toEqual([
        expect.objectContaining({
          kind: "poisoned-traversal",
          reason: expect.stringContaining("must be a valid Dialog cursor"),
        }),
      ]);
    });

    it("poisons traversal when cursor.*TurnsSince has a non-cursor receiver", () => {
      const document = parse(`
"arc";

function Main() {
  let startedAt = Num();
  startedAt.$set(1);
  if (startedAt.totalTurnsSince(Dialog.cursor) > 0) {
    $instruct(\`pivot\`);  }
}
`);

      const runtime = new Runtime()
        .add("dialog-non-cursor-receiver-arc", document)
        .init();
      const seeded = runtime.newTraversal(
        arc("dialog-non-cursor-receiver-arc", "Main"),
      );
      seeded.phase = "entered";
      const brief = startTerminal(runtime, [seeded], EMPTY_DIALOG);

      expect(rootTraversal(brief).phase).toBe("poisoned");
      expect(brief.issues).toEqual([
        expect.objectContaining({
          kind: "poisoned-traversal",
          reason: expect.stringContaining("must be a valid Dialog cursor"),
        }),
      ]);
    });
  });

  describe("cursor.views", () => {
    const REVIEWER_DIALOG: Dialog = {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
      view: "reviewer",
    };

    // Capture the baseline before the observation and instruction. The later
    // comparison reads the live cursor only after both actions resolve.
    function markedRuntime(name: string) {
      const document = parse(`
"arc";

function Main() {
  let mark = Dialog.Cursor();
  let topic = Str();
  topic.observing = \`what topic\`;
  mark.$set(Dialog.cursor);

  $observe(topic);
  $instruct(\`work\`);
  if (Dialog.cursor.userTurnsSince(mark) >= 1) {
    $instruct(\`enough\`);  }
}
`);
      const runtime = new Runtime().add(name, document).init();
      const seeded = runtime.newTraversal(arc(name, "Main"));
      seeded.phase = "entered";
      return { runtime, seeded };
    }

    it("stamps stored cursors with the supplied dialog's view and round-trips it", () => {
      const { runtime, seeded } = markedRuntime("cursor-stamp-arc");
      const brief = startRun(runtime, [seeded], REVIEWER_DIALOG);
      expect(brief.observations).toHaveLength(1);
      expect(rootTraversal(brief).cells.mark).toEqual({
        user: 0,
        self: 0,
        view: "reviewer",
      });

      const revived = JSON.parse(
        JSON.stringify(brief.traversals),
      ) as ArcTraversalSet;
      const root = revived.find(
        (traversal) => traversal.enteredBy === undefined,
      );
      expect(root?.cells.mark).toEqual({
        user: 0,
        self: 0,
        view: "reviewer",
      });
    });

    it("keeps same-view TurnsSince semantics", () => {
      const { runtime, seeded } = markedRuntime("cursor-same-view-arc");
      let currentDialog: Dialog = REVIEWER_DIALOG;
      const first = startRun(runtime, [seeded], () => currentDialog);

      currentDialog = {
        cursor: { user: 2, self: 0 },
        lastTurns: [],
        view: "reviewer",
      };
      const after = progressBrief(runtime, first, {
        move: "proceed",
        observations: {
          [first.observations[0]!.id]: { status: "resolved", value: "x" },
        },
      });
      expect(after.issues).toEqual([]);
      expect(after.instructions.map((item) => item.text)).toEqual(["work"]);
      const enough = progressBrief(runtime, after, {
        move: "proceed",
        instructions: appliedInstructions(after),
      });
      expect(enough.instructions.map((item) => item.text)).toEqual(["enough"]);
    });

    it("treats unstamped cursors and unstamped dialogs as the default view", () => {
      const { runtime, seeded } = markedRuntime("cursor-default-view-arc");
      let currentDialog: Dialog = EMPTY_DIALOG;
      const first = startRun(runtime, [seeded], () => currentDialog);
      expect(rootTraversal(first).cells.mark).toEqual({ user: 0, self: 0 });

      currentDialog = { cursor: { user: 2, self: 0 }, lastTurns: [] };
      const after = progressBrief(runtime, first, {
        move: "proceed",
        observations: {
          [first.observations[0]!.id]: { status: "resolved", value: "x" },
        },
      });
      expect(after.issues).toEqual([]);
      expect(after.instructions.map((item) => item.text)).toEqual(["work"]);
      const enough = progressBrief(runtime, after, {
        move: "proceed",
        instructions: appliedInstructions(after),
      });
      expect(enough.instructions.map((item) => item.text)).toEqual(["enough"]);
    });

    it("poisons a cross-view comparison with a reason naming both views", () => {
      const { runtime, seeded } = markedRuntime("cursor-cross-view-arc");
      let currentDialog: Dialog = REVIEWER_DIALOG;
      const first = startRun(runtime, [seeded], () => currentDialog);

      currentDialog = { cursor: { user: 2, self: 0 }, lastTurns: [] };
      const work = progressBrief(runtime, first, {
        move: "proceed",
        observations: {
          [first.observations[0]!.id]: { status: "resolved", value: "x" },
        },
      });
      expect(work.instructions.map((item) => item.text)).toEqual(["work"]);
      expect(work.issues).toEqual([]);

      // After the instruction is applied, compare the reviewer-view baseline
      // with the live default-view cursor and report the authored error.
      const poisoned = progressTerminal(runtime, work, {
        move: "proceed",
        instructions: appliedInstructions(work),
      });
      expect(poisoned.issues).toHaveLength(1);
      expect(poisoned.issues[0]).toMatchObject({
        kind: "poisoned-traversal",
        reasonCode: "cross-view-comparison",
      });
      expect(poisoned.issues[0]?.reason).toContain(
        "the receiver was read under the default view",
      );
      expect(poisoned.issues[0]?.reason).toContain(
        'the baseline under view "reviewer"',
      );
      expect("instructions" in poisoned).toBe(false);
      expect("judgments" in poisoned).toBe(false);
      expect("allowedMoves" in poisoned).toBe(false);
      expect(poisoned.canProgress).toBe(false);
      expect(rootTraversal(poisoned).phase).toBe("poisoned");
    });

    it("still rejects a live cursor that moved backwards within one view", () => {
      const { runtime, seeded } = markedRuntime("cursor-backwards-arc");
      let currentDialog: Dialog = {
        cursor: { user: 3, self: 0 },
        lastTurns: [],
        view: "reviewer",
      };
      const first = startRun(runtime, [seeded], () => currentDialog);

      currentDialog = {
        cursor: { user: 1, self: 0 },
        lastTurns: [],
        view: "reviewer",
      };
      const work = progressBrief(runtime, first, {
        move: "proceed",
        observations: {
          [first.observations[0]!.id]: { status: "resolved", value: "x" },
        },
      });
      expect(work.instructions.map((item) => item.text)).toEqual(["work"]);
      expect(work.issues).toEqual([]);
      const poisoned = progressTerminal(runtime, work, {
        move: "proceed",
        instructions: appliedInstructions(work),
      });
      expect(rootTraversal(poisoned).phase).toBe("poisoned");
      expect(poisoned.issues).toEqual([
        expect.objectContaining({
          kind: "poisoned-traversal",
          reasonCode: "cursor-moved-backwards",
        }),
      ]);
    });
  });
});

describe("Equality across types", () => {
  const lints = (body: string) =>
    analyzeDocument(parse(`"arc"; function Main() { ${body} }`)).lintIssues.map(
      (issue) => issue.code,
    );

  it("expr.equality compares values of different types as unequal without coercion", () => {
    const source = "cross-type-equality";
    const runtime = new Runtime()
      .add(
        source,
        parse(`"arc"; function Main() {
          let number = Num(); let text = Str(); let flag = Bool();
          let digits = Bool(); let flagged = Bool(); let literals = Bool();
          let arrays = Bool(); let same = Bool();
          number.$set(1); text.$set("1"); flag.$set(true);
          digits.$set(number == text);
          flagged.$set(flag != number);
          literals.$set(1 == "1");
          arrays.$set([1] == ["1"]);
          same.$set(number == 1);
        }`),
      )
      .init();
    const seeded = runtime.newTraversal(arc(source, "Main"));
    seeded.phase = "entered";
    expect(
      rootTraversal(startTerminal(runtime, [seeded], EMPTY_DIALOG)).cells,
    ).toMatchObject({
      digits: false,
      flagged: true,
      literals: false,
      arrays: false,
      same: true,
    });
  });

  it.each([
    [
      "a cell",
      "let at = Dialog.Cursor(); let other = Dialog.Cursor(); if (at == other) {}",
    ],
    ["a live cursor", "let at = Dialog.Cursor(); if (at != Dialog.cursor) {}"],
    ["a scalar", "let at = Dialog.Cursor(); if (at == 1) {}"],
    ["an array element", "let at = Dialog.Cursor(); if ([at] == []) {}"],
    [
      "a conditional branch",
      "let at = Dialog.Cursor(); let flag = Bool(); if ((flag ? at : 1) == 1) {}",
    ],
  ])(
    "expr.equality keeps Dialog.Cursor out when compared with %s",
    (_case, body) => {
      expect(() => parse(`"arc"; function Main() { ${body} }`)).toThrow(
        /COMPARISON_VALUE_TYPE/,
      );
    },
  );

  it.each([
    ["a number and a string", 'let a = Num(); a.$set(1); if (a == "1") {}'],
    ["a boolean and a number", "let a = Bool(); a.$set(true); if (a != 1) {}"],
    ["an Artifact and a path", 'let a = Artifact("x.md"); if (a == "x.md") {}'],
    [
      "a misspelled Enum literal",
      'let a = Enum(["cold", "warm"]); a.$set("cold"); if (a == "wram") {}',
    ],
    [
      "Enums without a shared value",
      'let a = Enum(["x"]); let b = Enum(["y"]); a.$set("x"); b.$set("y"); if (a == b) {}',
    ],
    [
      "arrays with disjoint element types",
      "let a = Array(Num()); let b = Array(Str()); a.$set([]); b.$set([]); if (a == b) {}",
    ],
    [
      "structs with different fields",
      'let a = Struct({ x: Str() }); let b = Struct({ y: Str() }); a.$set({ x: "1" }); b.$set({ y: "1" }); if (a == b) {}',
    ],
    [
      "a union with no matching member",
      'let a = Union([Num(), Enum(["none"])]); a.$set(1); if (a == true) {}',
    ],
    [
      "a misaligned literal array position",
      'let a = Num(); a.$set(1); if ([a, "x"] == ["x", a]) {}',
    ],
  ])("expr.equality lint flags %s", (_case, body) => {
    expect(lints(body)).toContain("comparison-never-equal");
  });

  it.each([
    ["two numbers", "let a = Num(); a.$set(1); if (a == 2) {}"],
    [
      "an Enum member literal",
      'let a = Enum(["cold", "warm"]); a.$set("cold"); if (a == "warm") {}',
    ],
    [
      "an Enum and a Str",
      'let a = Enum(["x"]); let b = Str(); a.$set("x"); b.$set("x"); if (a == b) {}',
    ],
    [
      "a union and a Str that may match",
      'let a = Union([Num(), Enum(["none"])]); let b = Str(); a.$set(1); b.$set("x"); if (a == b) {}',
    ],
    [
      "a union and a member literal",
      'let a = Union([Num(), Enum(["none"])]); a.$set(1); if (a != "none") {}',
    ],
    [
      "an empty array literal",
      "let a = Array(Num()); a.$set([]); if (a == []) {}",
    ],
    [
      "a node state",
      "$enter(Child); if (Child.state == State.COVERED) {} function Child() {}",
    ],
    ["an ordering", "let a = Num(); a.$set(1); if (a > 2) {}"],
  ])("expr.equality lint accepts %s", (_case, body) => {
    expect(lints(body)).not.toContain("comparison-never-equal");
  });

  it("expr.equality lint reports the enclosing statement across hooks and $map callbacks", () => {
    const lines = analyzeDocument(
      parse(`"arc";
function Main() {
  let count = Num();
  let items = Array(Num());
  this.trigger = () => {
    return count == "a";
  };
  this.guard = () => {
    if (count == "b") return State.SKIPPED;
  };
  this.catchDeflection = () => {
    return count == "c";
  };
  this.effects = () => {
    if (count == "d") {
      count.$set(1);
    }
  };
  $instructLoop(\`go\`, {
    resolveWhen: () => count == "e",
  });
  items.$set([1]);
  items.$map(() => {
    if (span.item == "f") {
      $instruct(\`item\`);
    }
  });
  $instruct(\`\${count == "g"}\`);
}
`),
    )
      .lintIssues.filter((issue) => issue.code === "comparison-never-equal")
      .map((issue) => issue.loc?.start.line)
      .sort((left, right) => left! - right!);
    expect(lines).toEqual([6, 9, 12, 15, 20, 24, 28]);
  });
});

describe("Union operations", () => {
  function run(body: string) {
    const source = "union-operations";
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

  it("expr.satisfies branches on concrete admission across writes and unset", () => {
    const { runtime, seeded } = run(`
      let x = Union([Num(), Str()]); let next = Num(); let checks = Array(Bool());
      checks.$set([x.satisfies(Num())]);
      x.$set(9); if (x.satisfies(Num())) { next.$set(x + 1); }
      checks.$set([checks[0], x.satisfies(Num())]);
      x.$set("9"); if (x.satisfies(Num())) { next.$set(x + 1); }
      let stringChecks = Array(Bool()); stringChecks.$set([x.satisfies(Num()), x.satisfies(Str())]);
      x.$unset(); let missing = Bool(); missing.$set(x.satisfies(Str()));
    `);
    const brief = startRun(runtime, [seeded], EMPTY_DIALOG);
    expect(brief.issues).toEqual([]);
    expect(rootTraversal(brief).cells).toMatchObject({
      checks: [false, true],
      next: 10,
      stringChecks: [false, true],
      missing: false,
    });
  });

  it("expr.satisfies admits overlapping alternatives in either order and applies recursive write guarantees", () => {
    for (const members of [
      'Enum(["low", "high"]), Str()',
      'Str(), Enum(["low", "high"])',
    ]) {
      const { runtime, seeded } = run(`
        let x = Union([${members}]); let n = RangedInt(1, 10);
        let record = Struct({ rows: Array(Union([Str(), Num()])) });
        let file = Artifact("notes.md"); let cursor = Dialog.Cursor(); let flag = Bool(); let checks = Array(Bool());
        x.$set("low"); n.$set(20.5); flag.$set(false); cursor.$set(Dialog.cursor);
        record.$set({ rows: ["low", 2] });
        checks.$set([x.satisfies(Str()), x.satisfies(Enum(["low", "high"])), x.satisfies(Union([Num(), Str()])),
          n.satisfies(Num()), n.satisfies(Index()), flag.satisfies(Bool()), file.satisfies(Artifact()),
          cursor.satisfies(Dialog.Cursor()), record.satisfies(Struct({ rows: Array(Union([Str(), Num()])) })),
          record.satisfies(Struct({ rows: Array(Str()) }))]);
        x.$set("other"); let other = Bool(); other.$set(x.satisfies(Enum(["low", "high"])));
      `);
      const brief = startRun(runtime, [seeded], EMPTY_DIALOG);
      expect(brief.issues).toEqual([]);
      expect(rootTraversal(brief).cells).toMatchObject({
        checks: [true, true, true, true, false, true, true, true, true, false],
        other: false,
      });
    }
  });

  it("expr.satisfies reads fields indexed elements and map items through their current values", () => {
    const { runtime, seeded } = run(`
      let record = Struct({ hour: Union([Num(), Str()]) }); let missing = Bool(); let present = Bool();
      let hours = Array(Union([Num(), Str()])); let i = Num(); let element = Bool(); let flags = Array(Bool());
      missing.$set(record.hour.satisfies(Num())); record.$set({ hour: 9 }); present.$set(record.hour.satisfies(Num()));
      hours.$set(["9", 9]); i.$set(1); element.$set(hours[i].satisfies(Index()));
      hours.$map(() => span.result.$set(span.item.satisfies(Num())), flags);
    `);
    const brief = startRun(runtime, [seeded], EMPTY_DIALOG);
    expect(brief.issues).toEqual([]);
    expect(rootTraversal(brief).cells).toMatchObject({
      missing: false,
      present: true,
      element: true,
      flags: [false, true],
    });
    for (const [setup, reasonCode] of [
      ["", "unset-value"],
      ["hours.$set([]);", "array-index-out-of-range"],
    ] as const) {
      const invalid = run(
        `let hours = Array(Num()); let ok = Bool(); ${setup} ok.$set(hours[0].satisfies(Num()));`,
      );
      expect(
        startTerminal(invalid.runtime, [invalid.seeded], EMPTY_DIALOG).issues,
      ).toContainEqual(expect.objectContaining({ reasonCode }));
    }
  });

  it("expr.satisfies validates static specs and scoped receivers while preserving host operations", () => {
    for (const operand of [
      "x.satisfies()",
      "x.satisfies(Num(), Str())",
      "x.satisfies(x)",
      "x.satisfies(Num({ observing: 'n' }))",
      "x.satisfies(RangedInt(1, 3))",
      "x.satisfies(Struct({ a: Array(Index()) }))",
      "x.satisfies(Enum([]))",
      "unknown.satisfies(Num())",
      "args.missing.satisfies(Num())",
      "span.item.satisfies(Num())",
    ]) {
      expect(() =>
        parse(
          `"arc"; function Main() { let x = Num(); let ok = Bool(); ok.$set(${operand}); }`,
        ),
      ).toThrow();
    }
    const document = parse(
      `"arc"; import H from "host:example"; function Main() { let ok = Bool(); ok.$set(H.api.satisfies(42)); }`,
    );
    expect(document.roots[0]!.statements[0]).toMatchObject({
      value: { kind: "host-call", operation: "satisfies", target: ["api"] },
    });
  });

  it("union.runtime equality is symmetric across covered alternatives and preserves Enum string equality", () => {
    const { runtime, seeded } = run(`
      let hour = Union([Num(), Enum(["no_preference"])]);
      let first = Bool(); let second = Bool(); let third = Bool(); let fourth = Bool(); let missing = Bool();
      let reversed = Bool(); reversed.$set("no_preference" == hour);
      missing.$set(hour == "no_preference");
      hour.$set(9);
      first.$set(hour == "no_preference"); second.$set("no_preference" != hour);
      hour.$set("no_preference"); third.$set(hour == "no_preference");
      let text = Str(); text.$set("no_preference"); fourth.$set(hour == text);
    `);
    const brief = startRun(runtime, [seeded], EMPTY_DIALOG);
    expect(rootTraversal(brief).cells).toMatchObject({
      first: false,
      second: true,
      third: true,
      fourth: true,
      missing: false,
      reversed: false,
    });
    expect(brief.issues).toEqual([]);
  });

  it("union.runtime ordering follows authored Enum order and never falls through after selection", () => {
    const { runtime, seeded } = run(`
      let forward = Union([Enum(["low", "high"]), Enum(["high", "low"])]);
      let reverse = Union([Enum(["high", "low"]), Enum(["low", "high"])]);
      let first = Bool(); let second = Bool();
      forward.$set("low"); reverse.$set("low");
      first.$set(forward < "high"); second.$set(reverse < "high");
    `);
    expect(
      rootTraversal(startRun(runtime, [seeded], EMPTY_DIALOG)).cells,
    ).toMatchObject({ first: true, second: false });
    const invalid = run(`
      let choice = Union([Enum(["low", "high"]), Str()]);
      let result = Bool(); choice.$set("low"); result.$set(choice < "outside");
    `);
    const terminal = startTerminal(
      invalid.runtime,
      [invalid.seeded],
      EMPTY_DIALOG,
    );
    expect(terminal.issues).toContainEqual(
      expect.objectContaining({ reasonCode: "invalid-comparison-operands" }),
    );
    expect(rootTraversal(terminal).cells.result).toBeUndefined();
  });

  it("union.runtime compares unrelated declarations by held value", () => {
    const { runtime, seeded } = run(`
      let left = Union([Num(), Bool()]); let right = Union([Str(), Bool()]);
      let different = Bool(); let same = Bool();
      left.$set(9); right.$set("text"); different.$set(left == right);
      left.$set(true); right.$set(true); same.$set(left == right);
    `);
    const brief = startRun(runtime, [seeded], EMPTY_DIALOG);
    expect(rootTraversal(brief).cells).toMatchObject({
      different: false,
      same: true,
    });
    expect(brief.issues).toEqual([]);
  });

  it("union.runtime compares a held number with a broader Str as unequal", () => {
    const { runtime, seeded } = run(`
      let hour = Union([Num(), Enum(["no_preference"])]);
      let text = Str(); let same = Bool(); let different = Bool();
      text.$set("no_preference"); hour.$set(9);
      same.$set(hour == text); different.$set(hour != text);
    `);
    const brief = startRun(runtime, [seeded], EMPTY_DIALOG);
    expect(rootTraversal(brief).cells).toMatchObject({
      same: false,
      different: true,
    });
    expect(brief.issues).toEqual([]);
  });

  it("union.runtime recursively compares fixed containers using their Union fields and elements", () => {
    const { runtime, seeded } = run(`
      let mixed = Array(Union([Num(), Str()])); let numbers = Array(Num());
      let left = Struct({ nested: Struct({ hour: Union([Num(), Str()]) }) });
      let right = Struct({ nested: Struct({ hour: Num() }) });
      let records = Array(Struct({ hour: Union([Num(), Str()]) }));
      let expected = Array(Struct({ hour: Num() }));
      let a = Bool(); let b = Bool(); let c = Bool(); let d = Bool();
      mixed.$set([9, "no_preference"]); numbers.$set([9, 10]); a.$set(mixed == numbers);
      left.$set({ nested: { hour: "no_preference" } }); right.$set({ nested: { hour: 9 } }); b.$set(left != right);
      records.$set([{ hour: 9 }]); expected.$set([{ hour: 9 }]); c.$set(records == expected);
      mixed.$set([]); numbers.$set([]); d.$set(mixed == numbers);
    `);
    const brief = startRun(runtime, [seeded], EMPTY_DIALOG);
    expect(rootTraversal(brief).cells).toMatchObject({
      a: false,
      b: true,
      c: true,
      d: true,
    });
    expect(brief.issues).toEqual([]);
  });

  it("union.runtime judges literal arrays by aligned position", () => {
    const { runtime, seeded } = run(`
      let hour = Union([Num(), Enum(["no_preference"])]); let same = Bool();
      hour.$set("no_preference"); same.$set([hour, 1] == ["no_preference", 1]);
    `);
    const brief = startRun(runtime, [seeded], EMPTY_DIALOG);
    expect(rootTraversal(brief).cells.same).toBe(true);
    expect(brief.issues).toEqual([]);
    const swapped = run(`
      let hour = Union([Num(), Enum(["no_preference"])]); let same = Bool();
      hour.$set("no_preference"); same.$set([hour, 1] == [1, "no_preference"]);
    `);
    expect(
      rootTraversal(startRun(swapped.runtime, [swapped.seeded], EMPTY_DIALOG))
        .cells.same,
    ).toBe(false);
  });

  it("union.runtime guards admit actual numeric boolean and regex operands without narrowing declarations", () => {
    const { runtime, seeded } = run(`
      let hour = Union([Num(), Enum(["no_preference"])]); let next = Num(); let finite = Bool();
      hour.$set(9); if (!hour.isUnset() && hour != "no_preference") { next.$set(hour + 1); finite.$set(Num.isFinite(hour)); }
      let flag = Union([Bool(), Str()]); let enabled = Bool(); flag.$set(true); if (flag) { enabled.$set(true); }
      let text = Union([Str(), Num()]); let matched = Bool(); text.$set("hello"); matched.$set(/^he/.test(text));
      let rendered = Str(); let values = Array(Union([Num(), Str()])); values.$set([9, "none"]);
      rendered.$set(\`\${hour}:\${values}:\${fmt(values)}\`);
    `);
    const brief = startRun(runtime, [seeded], EMPTY_DIALOG);
    expect(rootTraversal(brief).cells).toMatchObject({
      next: 10,
      finite: true,
      enabled: true,
      matched: true,
    });
    expect(rootTraversal(brief).cells.rendered).toContain("9:9,none:");
    expect(brief.issues).toEqual([]);
    const invalid = run(
      `let value = Union([Num(), Str()]); let result = Num(); value.$set("none"); result.$set(value + 1);`,
    );
    expect(
      startTerminal(invalid.runtime, [invalid.seeded], EMPTY_DIALOG).issues,
    ).toContainEqual(
      expect.objectContaining({ reasonCode: "non-numeric-arithmetic-operand" }),
    );
  });
});

it("cursor.snapshot restores scoped counts and distinguishes signed user, self and total deltas", () => {
  const source = `"arc"; function Main() {
    let initial = Dialog.Cursor(); let savedText = Str(); let changes = Array(Num());
    initial.$set(Dialog.cursor); savedText.$set("before"); $instruct("pause");
    changes.$set([Dialog.cursor.userTurnsSince(initial), Dialog.cursor.selfTurnsSince(initial),
      Dialog.cursor.totalTurnsSince(initial), initial.totalTurnsSince(Dialog.cursor)]);
    $instruct("resume");
  }`;
  const create = () => new Runtime().add("cursor-counts", parse(source)).init();
  const firstRuntime = create();
  const first = firstRuntime.enterArc(arc("cursor-counts", "Main"), () => ({
    cursor: { user: 3, self: 1 },
    lastTurns: [],
  }));
  if (!first.canProgress) throw new Error("Expected a pending instruction");
  const fresh = create();
  const dialog = { cursor: { user: 5, self: 6 }, lastTurns: [] };
  const pending = startRun(
    fresh,
    JSON.parse(JSON.stringify(first.traversals)),
    dialog,
  );
  expect(rootTraversal(pending).cells.savedText).toBe("before");
  const next = progressBrief(fresh, pending, {
    move: "proceed",
    instructions: appliedInstructions(pending),
  });
  expect(rootTraversal(next).cells.changes).toEqual([2, 5, 7, -7]);
});

it("dialog.last-user-message reads as unset when the supplied turns contain no user message", () => {
  const runtime = new Runtime()
    .add(
      "no-user",
      parse(`"arc"; function Main() {
    let text = Str(); text.$set(Dialog.lastUserMessage);
  }`),
    )
    .init();
  const seeded = runtime.newTraversal(arc("no-user", "Main"));
  seeded.phase = "entered";
  seeded.cells.text = "previous";
  const done = startTerminal(runtime, [seeded], {
    cursor: { user: 0, self: 1 },
    lastTurns: [{ role: "self", message: "later" }],
  });
  expect(done.issues).toContainEqual(
    expect.objectContaining({ reasonCode: "invalid-cell-assignment" }),
  );
  expect(rootTraversal(done).cells.text).toBe("previous");
});
