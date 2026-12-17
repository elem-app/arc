import { describe, expect, it } from "vitest";

import { hmd } from "../src/host-utils/index.js";
import { analyzeDocument, parse, validate } from "../src/parser/index.js";
import { Runtime } from "../src/runtime/index.js";
import type { ArcTraversalSet, HostModuleSpec } from "../src/types/index.js";
import {
  actionProgress,
  actionTerminal,
  arc,
  EMPTY_DIALOG,
  progressTerminal,
  rootTraversal,
  startRun,
  startTerminal,
} from "./helpers.js";

const source = "array-addition";
const main = arc(source, "Main");

function script(body: string) {
  return parse('"arc"; function Main() {' + body + "}");
}

describe("array addition", () => {
  it("concatenates in order and snapshots the queue on self-assignment", () => {
    const document = script(`
      let queue = Array(Num()); let copy = Array(Num()); let same = Bool();
      let records = Array(Struct({ ids: Array(Num()) })); let saved = Array(Struct({ ids: Array(Num()) }));
      queue.$set([1, 2]); copy.$set(queue); queue.$set(queue + [3, 2]);
      same.$set(([] + [1, 2]) + [3, 2] == [1, 2] + ([3, 2] + []));
      records.$set([{ids: queue}]); saved.$set(records + [{ids: []}]);
      records[0].ids[0].$set(8);
    `);
    const terminal = actionTerminal(
      new Runtime()
        .add(source, document)
        .init()
        .enterArc(main, () => EMPTY_DIALOG),
    );
    expect(rootTraversal(terminal).cells).toMatchObject({
      queue: [1, 2, 3, 2],
      copy: [1, 2],
      same: true,
      saved: [{ ids: [1, 2, 3, 2] }, { ids: [] }],
    });
  });

  it("checks concatenated members at the typed destination", () => {
    const document = script(
      'let out = Array(Union([Num(), Str()])); out.$set([1] + ["x"]);',
    );
    expect(validate(JSON.parse(JSON.stringify(document)))).toEqual([]);
    const terminal = actionTerminal(
      new Runtime()
        .add(source, document)
        .init()
        .enterArc(main, () => EMPTY_DIALOG),
    );
    expect(rootTraversal(terminal).cells.out).toEqual([1, "x"]);
    for (const expr of [
      'out + ["x"]',
      '["x"] + out',
      'out + (true ? [1] : ["x"])',
    ])
      expect(() =>
        script(`let out = Array(Num()); out.$set(${expr});`),
      ).toThrow(/CELL_VALUE_TYPE/);
    for (const expr of ["[1] + 2", '"x" + "y"'])
      expect(() =>
        script(`let value = Bool(); value.$set((${expr}) == []);`),
      ).toThrow(/INVALID_ADDITION_OPERANDS/);
    expect(() =>
      script("let value = Bool(); value.$set(([] * []) == []);"),
    ).toThrow(/NON_NUMERIC_ARITHMETIC_OPERAND/);
    expect(() => script("if ([] + []) {}")).toThrow(/NON_BOOLEAN_CONDITION/);
    for (const action of ["a[a + b].$set(1)", "x.$set(a[a + b])"])
      expect(() =>
        script(
          `let a = Array(Num()); let b = Array(Num()); let x = Num(); ${action};`,
        ),
      ).toThrow(/array index/i);
  });

  it("resolves addition domains at parse and host registration", () => {
    const withHost = (body: string) =>
      parse(`"arc"; import H from "host:h"; function Main(){${body}}`);
    for (const expr of ["[] + H.a()", "H.a() + []"])
      expect(() =>
        withHost(`let b = Bool(); b.$set(Num.isFinite(${expr}));`),
      ).toThrow(/NON_NUMERIC_IS_FINITE_ARGUMENT/);
    const num = withHost("let n = Num(); n.$set(H.a() + H.b());");
    const list = withHost("let a = Array(Num()); a.$set(H.a() + H.b());");
    const bool = withHost("let b = Bool(); b.$set(H.a() + H.b());");
    const condition = withHost("if (H.a() + H.b()) {}");
    const register = (doc: ReturnType<typeof parse>, module: HostModuleSpec) =>
      new Runtime({ hostModules: new Map([["h", module]]) }).add(source, doc);
    const numbers = hmd.define({ a: () => hmd.Num(), b: () => hmd.Num() });
    const arrays = hmd.define({
      a: () => hmd.Array(hmd.Num()),
      b: () => hmd.Array(hmd.Num()),
    });
    const mixed = hmd.define({
      a: () => hmd.Num(),
      b: () => hmd.Array(hmd.Num()),
    });
    expect(() => register(num, numbers)).not.toThrow();
    expect(() => register(list, arrays)).not.toThrow();
    expect(() => register(num, arrays)).toThrow(/CELL_VALUE_TYPE/);
    expect(() => register(list, numbers)).toThrow(/CELL_VALUE_TYPE/);
    expect(() => register(list, mixed)).toThrow(/INVALID_ADDITION_OPERANDS/);
    for (const module of [numbers, arrays]) {
      expect(() => register(bool, module)).toThrow(/CELL_VALUE_TYPE/);
      expect(() => register(condition, module)).toThrow(
        /NON_BOOLEAN_CONDITION/,
      );
    }
    const receiver = hmd.define({ send: (items = hmd.Array(hmd.Num())) => {} });
    const call = (expr: string) =>
      parse(`"arc"; import H from "host:h";
      function Main(args = { row: Struct({ ids: Array(Num()) }) }) {H.$send(args.row.ids + ${expr});}`);
    const rt = register(call("[2]"), receiver).init();
    const brief = actionProgress(
      rt.enterArc(main, () => EMPTY_DIALOG, { args: { row: { ids: [1] } } }),
    );
    expect(brief.hostCalls[0]?.arguments).toEqual([[1, 2]]);
    expect(() => register(call('["x"]'), receiver)).toThrow(
      /HOST_ARGUMENT_TYPE/,
    );
  });

  it("formats and compares concatenated values using their operand types", () => {
    const document = parse(`"arc";
      function Main(args = { names: Array(Str()), xs: Array(Enum(["x"])), files: Array(Artifact()) }) {
        let rendered = Str(); let paths = Str(); let check = Bool();
        rendered.$set(fmt(args.names + args.xs + [9], {array:{style:"json"}}));
        paths.$set(fmt(args.files + [Artifact("b.md")], {array:{style:"json"}}));
        check.$set((args.names + args.xs) + [9] == ["x", 9]);
      }`);
    const runtime = new Runtime().add(source, document).init();
    for (const n of [1, 128]) {
      const xs = Array<string>(n).fill("x");
      const terminal = actionTerminal(
        runtime.enterArc(main, () => EMPTY_DIALOG, {
          args: { names: [], xs, files: [{ $path: "a.md" }] },
        }),
      );
      expect(rootTraversal(terminal).cells).toMatchObject({
        rendered: JSON.stringify([...xs, 9]),
        paths: '["a.md","b.md"]',
        check: n === 1,
      });
    }
  });

  it("checks each addition operand statically and admits the final narrowed array at the write", () => {
    const doc = (expr: string) =>
      parse(`"arc"; function Main(args = {xs: Array(Union([Num(), Str()]))}) {
      let out = Array(Num());
      out.$set(${expr});
    }`);
    expect(() => doc('[1] + args.xs + ["x"] + args.xs')).toThrow(
      /CELL_VALUE_TYPE/,
    );
    for (const expr of [
      "[1] + args.xs + [2] + args.xs",
      "[1] + (args.xs + ([2] + args.xs))",
    ]) {
      const runtime = new Runtime().add(source, doc(expr)).init();
      for (const xs of [[], [3, 4], [3, "x"]]) {
        const terminal = actionTerminal(
          runtime.enterArc(main, () => EMPTY_DIALOG, { args: { xs } }),
        );
        if (xs.some((value) => typeof value === "string")) {
          expect(terminal.outcome).toBe("poisoned");
          expect(rootTraversal(terminal).cells.out).toBeUndefined();
          expect(terminal.issues).toContainEqual(
            expect.objectContaining({ reasonCode: "invalid-cell-assignment" }),
          );
        } else {
          expect(rootTraversal(terminal).cells.out).toEqual([
            1,
            ...xs,
            2,
            ...xs,
          ]);
        }
      }
    }
  });

  it("retains disjoint array lint and compares empty sums by value", () => {
    const document = script(`
      let a = Array(Num()); let b = Array(Num()); let c = Array(Str()); let equal = Bool();
      a.$set([]); b.$set([]); c.$set([]); equal.$set(a + b == c);
    `);
    expect(analyzeDocument(document).lintIssues).toContainEqual(
      expect.objectContaining({ code: "comparison-never-equal" }),
    );
    const terminal = actionTerminal(
      new Runtime()
        .add(source, document)
        .init()
        .enterArc(main, () => EMPTY_DIALOG),
    );
    expect(rootTraversal(terminal).cells.equal).toBe(true);
  });

  it("commits one append from the pinned queue across a host-call restart", () => {
    const document = parse(`"arc"; import H from "host:h"; function Main() {
      let queue = Array(Num()); queue.$set([1,2]); queue.$set(queue + H.more());
    }`);
    const runtime = () =>
      new Runtime({
        hostModules: new Map([
          ["h", hmd.define({ more: () => hmd.Array(hmd.Num()) })],
        ]),
      })
        .add(source, document)
        .init();
    const pending = actionProgress(
      runtime().enterArc(main, () => EMPTY_DIALOG),
    );
    expect(rootTraversal(pending).cells.queue).toEqual([1, 2]);
    const snapshot: ArcTraversalSet = JSON.parse(
      JSON.stringify(pending.traversals),
    );
    snapshot[0]!.cells.queue = [9];
    const resumed = runtime();
    const call = startRun(resumed, snapshot, EMPTY_DIALOG);
    expect(call.hostCalls.map((item) => item.id)).toEqual([
      pending.hostCalls[0]!.id,
    ]);
    const terminal = progressTerminal(resumed, call, {
      move: "proceed",
      hostCalls: {
        [call.hostCalls[0]!.id]: { status: "resolved", value: [3] },
      },
    });
    expect(rootTraversal(terminal).cells.queue).toEqual([1, 2, 3]);
  });

  it("preserves the destination when an addition operand fails admission", () => {
    for (const [expr, issue] of [
      ["[] + missing", "unset-value"],
      ["missing + []", "unset-value"],
      ["choice + 1", "non-numeric-arithmetic-operand"],
      ["choice + choice", "invalid-addition-operands"],
    ]) {
      const document =
        script(`let queue = Array(Num()); let missing = Array(Num()); let choice = Union([Num(), Str()]);
        let result = Num();
        ${issue === "unset-value" ? "queue" : "result"}.$set(${expr});`);
      const rt = new Runtime().add(source, document).init();
      const traversal = rt.newTraversal(main);
      traversal.phase = "entered";
      Object.assign(traversal.cells, { choice: "x", queue: [7], result: 7 });
      const terminal = startTerminal(rt, [traversal], EMPTY_DIALOG);
      expect(terminal.issues).toContainEqual(
        expect.objectContaining({ reasonCode: issue }),
      );
      expect(rootTraversal(terminal).cells).toMatchObject({
        queue: [7],
        result: 7,
      });
    }
  });
});
