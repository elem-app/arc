/**
 * Behavior tests for the Map and Span area (`map.*` entries in specs/testing.md).
 *
 * `arr.$map(callback, results?)` is a `$` resolved-once action: it reads one
 * pinned input array, runs its callback once per element under member-qualified
 * instance identity, and (when `results` is bound) commits one constructed
 * output array in a single write when it resolves. Each case feeds a
 * deterministic Arc source string, so there is no nondeterminism.
 */
import { describe, expect, it } from "vitest";

import { parse } from "../src/parser/index.js";
import type { ArcTraversalSet, MapActionState } from "../src/types/index.js";
import {
  actionProgress,
  appliedInstructions,
  arc,
  EMPTY_DIALOG,
  ownedChild,
  progressBrief,
  progressTerminal,
  resolvedHostCalls,
  rootTraversal,
  TestRuntime as Runtime,
  startRun,
  startTerminal,
  withExperimentalRewalk,
} from "./helpers.js";

function run(source: string, id: string, experimentalRewalk = false) {
  const document = experimentalRewalk
    ? withExperimentalRewalk(parse(source), "Main")
    : parse(source);
  const createRuntime = () => new Runtime().add(id, document).init();
  const runtime = createRuntime();
  const seeded = runtime.newTraversal(arc(id, "Main"));
  seeded.phase = "entered";
  return {
    runtime,
    createRuntime,
    brief: startRun(runtime, [seeded], EMPTY_DIALOG),
  };
}

function runTerminal(source: string, id: string, experimentalRewalk = false) {
  const document = experimentalRewalk
    ? withExperimentalRewalk(parse(source), "Main")
    : parse(source);
  const runtime = new Runtime().add(id, document).init();
  const seeded = runtime.newTraversal(arc(id, "Main"));
  seeded.phase = "entered";
  return {
    runtime,
    brief: startTerminal(runtime, [seeded], EMPTY_DIALOG),
  };
}

describe("Map and Span", () => {
  describe("map.host-call", () => {
    it("resolves one host-call action per member under member-qualified ids", () => {
      const { runtime, brief } = run(
        `
"arc";
import Memoir from "host:memoir";
function Main() {
  let items = Array(Str());
  items.$set(["a", "b"]);
  items.$map(() => { Memoir.facts.$apply(\`member \${span.item}\`); });
}
`,
        "map-host-call-members",
      );
      expect(brief.hostCalls[0]).toMatchObject({ arguments: ["member a"] });

      const second = progressBrief(runtime, brief, {
        move: "proceed",
        hostCalls: resolvedHostCalls(brief),
      });
      expect(second.hostCalls[0]).toMatchObject({ arguments: ["member b"] });
      expect(second.hostCalls[0]!.id).not.toBe(brief.hostCalls[0]!.id);

      const done = progressTerminal(runtime, second, {
        move: "proceed",
        hostCalls: resolvedHostCalls(second),
      });
      expect(rootTraversal(done).phase).toBe("completed");
    });
  });

  describe("map.value-transform", () => {
    it("commits the callback output array to results in input order", () => {
      const { brief } = runTerminal(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  nums.$set(["a", "b", "c"]);
  nums.$map(() => {
    span.result.$set(span.item);
  }, out);
}
`,
        "map-value-transform-arc",
      );

      expect(rootTraversal(brief).cells.out).toEqual(["a", "b", "c"]);
    });

    it("binds span.index and builds one ordered output per member", () => {
      const { brief } = runTerminal(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Num());
  nums.$set(["a", "b", "c"]);
  nums.$map(() => span.result.$set(span.index), out);
}
`,
        "map-span-index-arc",
      );

      // Each member ran once, in order: an output shorter or longer than the
      // input, or out of order, would fail this exact list.
      expect(rootTraversal(brief).cells.out).toEqual([0, 1, 2]);
    });

    it("accepts a concise expression-bodied callback", () => {
      const { brief } = runTerminal(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  nums.$set(["a", "b"]);
  nums.$map(() => span.result.$set(span.item), out);
}
`,
        "map-expr-body-arc",
      );

      expect(rootTraversal(brief).cells.out).toEqual(["a", "b"]);
    });

    it("replaces the receiver in one write when results is the receiver", () => {
      const { brief } = runTerminal(
        `
"arc";
function Main() {
  let xs = Array(Num());
  xs.$set([5, 6]);
  xs.$map(() => span.result.$set(span.index), xs);
}
`,
        "map-same-cell-arc",
      );

      // Evaluation read the pinned old list ([5, 6]); resolve replaced it with
      // the per-index outputs in one write.
      expect(rootTraversal(brief).cells.xs).toEqual([0, 1]);
    });

    it("retains the last reachable span.result write in a member", () => {
      const { brief } = runTerminal(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  nums.$set(["a", "b"]);
  nums.$map(() => {
    span.result.$set("first");
    span.result.$set("second");
  }, out);
}
`,
        "map-last-write-arc",
      );

      expect(rootTraversal(brief).cells.out).toEqual(["second", "second"]);
    });

    it("poisons when a member sets no span.result while results is bound", () => {
      const { brief } = runTerminal(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  let seen = Bool();
  nums.$set(["a"]);
  nums.$map(() => {
    seen.$set(true);
  }, out);
}
`,
        "map-missing-result-arc",
      );

      expect(rootTraversal(brief).phase).toBe("poisoned");
      expect(brief.issues).toEqual([
        expect.objectContaining({
          kind: "poisoned-traversal",
          reasonCode: "map-missing-result",
        }),
      ]);
    });

    it("does not apply results observation bounds to member output writes", () => {
      const { brief } = runTerminal(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Num());
  nums.$set(["a", "b", "c", "d"]);
  nums.$map(() => span.result.$set(span.index), out);
}
`,
        "map-range-fail-arc",
      );

      expect(rootTraversal(brief).phase).toBe("completed");
      expect(rootTraversal(brief).cells.out).toEqual([0, 1, 2, 3]);
    });
  });

  describe("map.filter-map", () => {
    it("collects only written results from a serialized filterMap Document", () => {
      const source = "filter-map-positive";
      const document = parse(`
        "arc"; function Main() {
          let arr1 = Array(Num());
          let arr2 = Array(Num());
          arr1.$set([1, 0, 1, 0]);
          arr1.$filterMap(() => {
            if (span.item > 0) { span.result.$set(span.item); }
          }, arr2);
        }`);
      const runtime = new Runtime()
        .add(source, JSON.parse(JSON.stringify(document)))
        .init();
      const root = runtime.newTraversal(arc(source, "Main"));
      root.phase = "entered";
      expect(
        rootTraversal(startTerminal(runtime, [root], EMPTY_DIALOG)).cells.arr2,
      ).toEqual([1, 1]);

      const action = document.roots[0]!.statements.find(
        (s) => s.kind === "map",
      )!;
      expect(action.skipUnset).toBe(true);
      Reflect.deleteProperty(action, "results");
      expect(() => new Runtime().add(source, document)).toThrow(
        /INVALID_DOCUMENT_SHAPE/,
      );
    });

    it("commits an empty filterMap result for all-skipped and empty input", () => {
      for (const [input, initialize] of [
        ["[0, 0]", ""],
        ["[]", "out.$set([9]);"],
      ]) {
        const { brief } = runTerminal(
          `
          "arc"; function Main() {
            let nums = Array(Num());
            let out = Array(Num());
            nums.$set(${input});
            ${initialize}
            nums.$filterMap(() => {
              if (span.item > 0) { span.result.$set(span.item); }
            }, out);
          }`,
          "filter-map-empty",
        );
        expect(rootTraversal(brief).cells.out).toEqual([]);
      }
    });

    it("runs filterMap without a destination for effects and leaves span.result unbound", () => {
      const source = (statement: string) => `"arc"; function Main() {
        let nums = Array(Num());
        let total = Num();
        nums.$set([1, 2, 3]);
        total.$set(0);
        ${statement}
      }`;
      const { brief } = runTerminal(
        source("nums.$filterMap(() => total.$set(total + span.item));"),
        "filter-map-effects",
      );
      expect(rootTraversal(brief).cells.total).toBe(6);
      expect(() =>
        parse(source("nums.$filterMap(() => span.result.$set(span.item));")),
      ).toThrow(/MAP_SPAN_RESULT_NO_RESULTS/);
      expect(() =>
        parse(
          source('nums.$filterMap(() => span.result.$set("wrong"), nums);'),
        ),
      ).toThrow(/SPAN_TYPE/);
    });

    it("preserves retained zero and input indices across filterMap suspension and deflection", () => {
      const { createRuntime, brief } = run(
        `
        "arc"; function Main() {
          let nums = Array(Num());
          let out = Array(Num());
          let ready = Bool();
          nums.$set([1, 0, 1]);
          out.$set([99]);
          nums.$filterMap(() => {
            if (span.index == 2) { $observeOrAsk(ready); }
            if (span.item > 0) {
              $enter(newcopy(Op), { args: { i: span.index }, returns: { i: span.result } });
            }
          }, out);
          function Op(args = { i: Index() }, returns = { i: Index() }) {
            this.effects = () => { returns.i.$set(args.i); };
          }
        }`,
        "filter-map-resume",
      );
      expect(rootTraversal(brief).cells.out).toEqual([99]);
      const fresh = createRuntime();
      const restored = actionProgress(
        fresh.start(
          JSON.parse(JSON.stringify(brief.traversals)),
          () => EMPTY_DIALOG,
        ),
      );
      const done = progressTerminal(fresh, restored, {
        move: "proceed",
        observations: {
          [restored.observations[0]!.id]: { status: "resolved", value: true },
        },
      });
      expect(rootTraversal(done).cells.out).toEqual([0, 2]);
      const deflected = progressTerminal(fresh, restored, { move: "deflect" });
      expect(deflected.outcome).toBe("deflected");
      expect(rootTraversal(deflected).cells.out).toEqual([99]);
    });
  });

  describe("map.for-each", () => {
    it("runs members for effects and writes no output array when results is omitted", () => {
      const { brief } = runTerminal(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let seen = Bool();
  nums.$set(["a", "b"]);
  nums.$map(() => {
    seen.$set(true);
  });
}
`,
        "map-for-each-arc",
      );

      expect(rootTraversal(brief).cells.seen).toBe(true);
    });

    it("runs each member exactly once and waits for its instruction application", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  nums.$set(["a", "b", "c"]);
  nums.$map(() => {
    $instruct(\`member \${span.index}\`);
  });
  $instruct(\`done\`);
}
`,
        "map-for-each-per-member-arc",
      );

      expect(brief.instructions.map((item) => item.text)).toEqual(["member 0"]);
      const firstId = brief.instructions[0]!.id;

      const repeated = progressBrief(runtime, brief, { move: "proceed" });
      expect(repeated.instructions.map((item) => item.text)).toEqual([
        "member 0",
      ]);
      expect(repeated.instructions[0]!.id).toBe(firstId);

      const afterFirst = progressBrief(runtime, repeated, {
        move: "proceed",
        instructions: appliedInstructions(repeated),
      });
      expect(afterFirst.instructions.map((item) => item.text)).toEqual([
        "member 1",
      ]);

      const afterSecond = progressBrief(runtime, afterFirst, {
        move: "proceed",
        instructions: appliedInstructions(afterFirst),
      });
      expect(afterSecond.instructions.map((item) => item.text)).toEqual([
        "member 2",
      ]);

      const tail = progressBrief(runtime, afterSecond, {
        move: "proceed",
        instructions: appliedInstructions(afterSecond),
      });
      expect(tail.instructions.map((item) => item.text)).toEqual(["done"]);

      const done = progressTerminal(runtime, tail, {
        move: "proceed",
        instructions: appliedInstructions(tail),
      });

      // The map exposes one live member at a time, and the tail stays behind
      // the map until every member has acknowledged its instruction.
      expect("instructions" in done).toBe(false);
    });
  });

  describe("map.empty-input", () => {
    it("resolves with an empty output array over an empty input", () => {
      const { brief } = runTerminal(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  let visited = Bool();
  visited.$set(false);
  nums.$set([]);
  nums.$map(() => {
    visited.$set(true);
    span.result.$set(span.item);
  }, out);
}
`,
        "map-empty-input-arc",
      );

      expect(rootTraversal(brief).cells).toMatchObject({
        out: [],
        visited: false,
      });
    });
  });

  describe("map.continuation", () => {
    it("re-walks the containing graph and re-fires an earlier branch when the results commit changes its read-set", () => {
      const { brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  nums.$set(["a", "b"]);
  if (out.isUnset() == false) {
    $instruct(\`filled\`);
  }
  nums.$map(() => span.result.$set(span.item), out);
}
`,
        "map-boundary-rewalk-arc",
        true,
      );

      // The branch sits before the $map and is skipped on the first pass (out is
      // unset). The results commit changes out, which the branch reads, so the
      // $map boundary re-walks the containing graph and the branch fires — it
      // could only fire via that boundary re-walk.
      expect(brief.instructions.map((item) => item.text)).toEqual(["filled"]);
    });

    it("advances without a containing re-walk when the map output changes nothing the graph reads", () => {
      const { brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  nums.$set(["a", "b"]);
  nums.$map(() => span.result.$set(span.item), out);
  $instruct(\`done\`);
}
`,
        "map-boundary-advance-arc",
      );

      // Nothing reads out, so the boundary advances rather than re-walking; the
      // trailing instruction is reached exactly once and the walk converges.
      expect(brief.instructions.map((item) => item.text)).toEqual(["done"]);
      expect(rootTraversal(brief).cells.out).toEqual(["a", "b"]);
      expect(rootTraversal(brief).phase).not.toBe("poisoned");
    });

    it("skips a completed map while seeking a later frontier", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  nums.$set(["a"]);
  nums.$map(() => {
    $instruct(\`member ran\`);
  });
  if (judge(\`continue\`)) {
    $instruct(\`done\`);
  }
}
`,
        "map-completion-pin-arc",
      );

      expect(brief.instructions.map((item) => item.text)).toEqual([
        "member ran",
      ]);
      const later = progressBrief(runtime, brief, {
        move: "proceed",
        instructions: appliedInstructions(brief),
      });
      expect(later.instructions).toEqual([]);
      expect(later.judgments).toHaveLength(1);

      const done = progressBrief(runtime, later, {
        move: "proceed",
        judgments: { [later.judgments[0]!.id]: true },
      });

      // Seeking the later judgment must replay the map's completion pin. If the
      // callback reran, "member ran" would reappear instead of the tail.
      expect(done.instructions.map((item) => item.text)).toEqual(["done"]);
    });

    it("re-reads the receiver when a containing re-walk releases the completion pin", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  let grow = Bool();
  nums.$set(["a"]);
  nums.$map(() => span.result.$set(span.item), out);
  $observeOrAsk(grow);
  if (grow == true) {
    nums.$set(["a", "b"]);
  }
}
`,
        "map-rewalk-reread-arc",
        true,
      );

      // The first walk maps the one-element receiver before the later
      // observation becomes the open frontier.
      expect(rootTraversal(brief).cells.out).toEqual(["a"]);
      expect(brief.observations).toHaveLength(1);

      const grown = progressTerminal(runtime, brief, {
        move: "proceed",
        observations: {
          [brief.observations[0]!.id]: { status: "resolved", value: true },
        },
      });

      // The branch grew the receiver, re-walking the graph; the pin releases and
      // the map re-reads nums, producing the longer output.
      expect(rootTraversal(grown).cells.out).toEqual(["a", "b"]);
    });

    it("re-walks a member locally on an in-callback read/write dependency and converges", () => {
      const { brief } = runTerminal(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  let flag = Bool();
  nums.$set(["x", "y"]);
  nums.$map(() => {
    if (flag == true) {
      span.result.$set("X");
    } else {
      span.result.$set("O");
    }
    flag.$set(span.item == "x");
  }, out);
}
`,
        "map-member-local-rewalk-arc",
        true,
      );

      // Member 0 first takes the else branch, then `flag.$set(true)` re-walks the
      // member so the if branch's "X" wins; member 1 settles on "O". Without a
      // member-local re-walk, member 0 would keep the stale "O".
      expect(rootTraversal(brief).cells.out).toEqual(["X", "O"]);
    });

    it("poisons a non-convergent member", () => {
      const { brief } = runTerminal(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let toggle = Bool();
  nums.$set(["a"]);
  nums.$map(() => {
    toggle.$set(toggle != true);
  });
}
`,
        "map-nonconvergent-arc",
        true,
      );

      expect(rootTraversal(brief).phase).toBe("poisoned");
      expect(brief.issues).toEqual([
        expect.objectContaining({
          kind: "poisoned-traversal",
          reasonCode: "seg-rewalk-limit-exceeded",
        }),
      ]);
    });
  });

  describe("map.enter-callback", () => {
    it("binds span.item into a child arg and span.result from a child return sink", () => {
      const { brief } = runTerminal(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  nums.$set(["a", "b"]);
  nums.$map(
    () => {
      $enter(newcopy(Op), {
        args: { input: span.item },
        returns: { output: span.result },
      });
    },
    out,
  );
  function Op(args = { input: Str() }, returns = { output: Str() }) {
    this.effects = () => {
      returns.output.$set(args.input);
    };
  }
}
`,
        "map-enter-callback-arc",
      );

      expect(rootTraversal(brief).cells.out).toEqual(["a", "b"]);
    });

    it("captures span.index by value into an Index() child argument", () => {
      const { brief } = runTerminal(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Num());
  nums.$set(["a", "b", "c"]);
  nums.$map(
    () => {
      $enter(newcopy(Op), {
        args: { idx: span.index },
        returns: { output: span.result },
      });
    },
    out,
  );
  function Op(args = { idx: Index() }, returns = { output: Num() }) {
    this.effects = () => {
      returns.output.$set(args.idx);
    };
  }
}
`,
        "map-enter-index-arc",
      );

      // span.index crossed the enter boundary as the child's Index() arg and was
      // returned per member.
      expect(rootTraversal(brief).cells.out).toEqual([0, 1, 2]);
    });

    it("resumes a member through a briefing child and commits its return into span.result", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  nums.$set(["x"]);
  nums.$map(
    () => {
      $enter(newcopy(Op), {
        args: { input: span.item },
        returns: { output: span.result },
      });
    },
    out,
  );
  function Op(args = { input: Str() }, returns = { output: Str() }) {
    let answer = Str();
    $observeOrAsk(answer);
    this.effects = () => {
      returns.output.$set(answer);
    };
  }
}
`,
        "map-enter-callback-blocks-arc",
      );

      // The member's child briefed on its own observation.
      expect(brief.observations).toHaveLength(1);
      const resumed = progressTerminal(runtime, brief, {
        move: "proceed",
        observations: {
          [brief.observations[0]!.id]: { status: "resolved", value: "deep" },
        },
      });

      expect(rootTraversal(resumed).cells.out).toEqual(["deep"]);
    });
  });

  describe("map.member-blocks", () => {
    it("suspends a briefing member and resumes it into the same member on report", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  let label = Str();
  nums.$set(["x"]);
  nums.$map(() => {
    $observeOrAsk(label);
    span.result.$set(label);
  }, out);
}
`,
        "map-member-blocks-arc",
      );

      // Member 0 briefed on `label` and the action is still pending.
      expect(brief.observations).toHaveLength(1);
      expect(rootTraversal(brief).cells.out).toBeUndefined();

      const resumed = progressTerminal(runtime, brief, {
        move: "proceed",
        observations: {
          [brief.observations[0]!.id]: { status: "resolved", value: "done" },
        },
      });

      expect(rootTraversal(resumed).cells.out).toEqual(["done"]);
    });

    it("resumes each member on its own brief across a multi-element input", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  let label = Str();
  nums.$set(["x", "y"]);
  nums.$map(() => {
    $observeOrAsk(label);
    span.result.$set(label);
  }, out);
}
`,
        "map-member-blocks-multi-arc",
      );

      // Member 0 is the open frontier; member 1 has not run yet.
      expect(brief.observations).toHaveLength(1);
      const afterFirst = progressBrief(runtime, brief, {
        move: "proceed",
        observations: {
          [brief.observations[0]!.id]: { status: "resolved", value: "a" },
        },
      });

      // Member 0 terminalized and member 1 is now the open frontier.
      expect(afterFirst.observations).toHaveLength(1);
      const afterSecond = progressTerminal(runtime, afterFirst, {
        move: "proceed",
        observations: {
          [afterFirst.observations[0]!.id]: { status: "resolved", value: "b" },
        },
      });

      expect(rootTraversal(afterSecond).cells.out).toEqual(["a", "b"]);
    });

    it("qualifies member brief sites so two members carry distinct brief ids", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  let label = Str();
  nums.$set(["x", "y"]);
  nums.$map(() => {
    $observeOrAsk(label);
    span.result.$set(label);
  }, out);
}
`,
        "map-member-brief-ids-arc",
      );

      const firstId = brief.observations[0]!.id;
      const afterFirst = progressBrief(runtime, brief, {
        move: "proceed",
        observations: { [firstId]: { status: "resolved", value: "a" } },
      });
      const secondId = afterFirst.observations[0]!.id;

      // The same authored observation, run in two members, must brief under
      // member-qualified ids — otherwise member 1's report could not be told
      // apart from member 0's.
      expect(secondId).not.toBe(firstId);
    });

    it("keeps a span.result staged before a block through report resume", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  let gate = Bool();
  nums.$set(["kept"]);
  nums.$map(() => {
    span.result.$set(span.item);
    $observeOrAsk(gate);
  }, out);
}
`,
        "map-staged-survives-arc",
      );

      expect(brief.observations).toHaveLength(1);
      const done = progressTerminal(runtime, brief, {
        move: "proceed",
        observations: {
          [brief.observations[0]!.id]: { status: "resolved", value: true },
        },
      });

      // `span.result` was staged before the block; resume terminalizes the
      // member from that staged value rather than losing it.
      expect(rootTraversal(done).cells.out).toEqual(["kept"]);
    });

    it("waits for each instruction before advancing the map member", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  nums.$set(["a", "b"]);
  nums.$map(() => {
    $instruct(\`first \${span.index}\`);
    $instruct(\`second \${span.index}\`);
  });
}
`,
        "map-member-partial-instruction-ack-arc",
      );

      let pending = brief;
      const issued = new Set<string>();
      for (const text of ["first 0", "second 0", "first 1", "second 1"]) {
        expect(pending.instructions.map((item) => item.text)).toEqual([text]);
        const id = pending.instructions[0]!.id;
        expect(issued.has(id)).toBe(false);
        issued.add(id);
        const waiting = progressBrief(runtime, pending, { move: "proceed" });
        expect(waiting.instructions).toEqual(pending.instructions);
        if (text === "second 1") {
          const done = progressTerminal(runtime, waiting, {
            move: "proceed",
            instructions: appliedInstructions(waiting),
          });
          expect(done.outcome).toBe("covered");
        } else {
          pending = progressBrief(runtime, waiting, {
            move: "proceed",
            instructions: appliedInstructions(waiting),
          });
        }
      }
    });

    it("preserves an inherited instruction hook while the member awaits application", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  this.deflectWhen = \`stop this member\`;
  let nums = Array(Str());
  nums.$set(["a"]);
  nums.$map(() => {
    $instruct(\`member instruction\`);
  });
  $instruct(\`done\`);
}
`,
        "map-member-inherited-hook-arc",
      );

      const instruction = brief.instructions[0]!;
      const hookId = instruction.postcheck!.judgmentIds[0]!;
      const waiting = progressBrief(runtime, brief, {
        move: "proceed",
        judgments: { [hookId]: false },
      });

      // The settled node hook is banked on this member's instruction while its
      // independent application evidence remains open.
      expect(waiting.instructions.map((item) => item.id)).toEqual([
        instruction.id,
      ]);
      expect(waiting.judgments).toEqual([]);

      const tail = progressBrief(runtime, waiting, {
        move: "proceed",
        instructions: appliedInstructions(waiting),
      });
      expect(tail.instructions.map((item) => item.text)).toEqual(["done"]);
    });
  });

  describe("map.json-restart", () => {
    it("resumes effects-only map and filterMap after a completed member", () => {
      for (const method of ["$map", "$filterMap"]) {
        const { createRuntime, brief } = run(
          `"arc"; function Main() {
            let items = Array(Num());
            let total = Num();
            let ready = Bool();
            items.$set([1, 10]);
            total.$set(0);
            items.${method}(() => {
              if (span.index == 1) { $observeOrAsk(ready); }
              total.$set(total + span.item);
            });
          }`,
          "effects-only-restart",
        );
        expect(rootTraversal(brief).cells.total).toBe(1);
        const fresh = createRuntime();
        const restored = startRun(
          fresh,
          JSON.parse(JSON.stringify(brief.traversals)),
          EMPTY_DIALOG,
        );
        const done = progressTerminal(fresh, restored, {
          move: "proceed",
          observations: {
            [restored.observations[0]!.id]: { status: "resolved", value: true },
          },
        });
        expect(rootTraversal(done).cells.total).toBe(11);
      }
    });

    it("resumes a blocked member across a JSON round-trip with earlier terminals intact", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  let label = Str();
  nums.$set(["p", "q"]);
  nums.$map(() => {
    $observeOrAsk(label);
    span.result.$set(label);
  }, out);
}
`,
        "map-json-restart-arc",
      );

      // Resolve member 0; member 1 becomes the open frontier.
      const afterFirst = progressBrief(runtime, brief, {
        move: "proceed",
        observations: {
          [brief.observations[0]!.id]: { status: "resolved", value: "P" },
        },
      });
      expect(afterFirst.observations).toHaveLength(1);

      // Persist the blocked arena as JSON, revive it, and resume from scratch.
      const revived = JSON.parse(
        JSON.stringify(afterFirst.traversals),
      ) as ArcTraversalSet;
      const revivedBrief = actionProgress(
        runtime.start(revived, () => EMPTY_DIALOG),
      );
      expect(revivedBrief.observations).toHaveLength(1);

      const done = progressTerminal(runtime, revivedBrief, {
        move: "proceed",
        observations: {
          [revivedBrief.observations[0]!.id]: {
            status: "resolved",
            value: "Q",
          },
        },
      });

      // Member 0's terminal ("P") survived the round-trip and joined member 1.
      expect(rootTraversal(done).cells.out).toEqual(["P", "Q"]);
    });

    it.each([
      [
        "pinned input",
        (state: MapActionState) => {
          state.pinnedInput[1] = 1;
        },
        /\$map pinned input violates its array guarantee.*string value/i,
      ],
      [
        "terminal result",
        (state: MapActionState) => {
          state.terminals[0] = 1;
        },
        /\$map terminal\[0\] violates its string guarantee/i,
      ],
      [
        "staged result",
        (state: MapActionState) => {
          state.staged = { set: true, value: 1 };
        },
        /\$map staged span\.result violates its string guarantee/i,
      ],
      [
        "strict result count",
        (state: MapActionState) => {
          state.terminals = [];
        },
        /Invalid persisted traversal state/,
      ],
      [
        "surplus strict result",
        (state: MapActionState) => {
          state.terminals.push("extra");
        },
        /Invalid persisted traversal state/,
      ],
      [
        "surplus filtered result",
        (state: MapActionState) => {
          state.terminals.push("extra");
        },
        /Invalid persisted traversal state/,
        "$filterMap",
      ],
      [
        "missing retained element",
        (state: MapActionState) => {
          delete state.terminals[0];
        },
        /Invalid persisted traversal state/,
      ],
      [
        "fractional cursor",
        (state: MapActionState) => {
          state.nextIndex = 1.5;
        },
        /Invalid persisted traversal state/,
        "$filterMap",
      ],
      [
        "cursor past the last member",
        (state: MapActionState) => {
          state.nextIndex = state.pinnedInput.length;
        },
        /Invalid persisted traversal state/,
        "$filterMap",
      ],
    ])(
      "rejects a restored arena with an invalid %s before member replay",
      (_label, corrupt, message, method = "$map") => {
        const { runtime, brief } = run(
          `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  let label = Str();
  nums.$set(["p", "q"]);
  nums.${method}(() => {
    $observeOrAsk(label);
    span.result.$set(label);
  }, out);
}
`,
          `map-restored-${_label.replace(" ", "-")}-arc`,
        );
        const afterFirst = progressBrief(runtime, brief, {
          move: "proceed",
          observations: {
            [brief.observations[0]!.id]: { status: "resolved", value: "P" },
          },
        });
        const revived = JSON.parse(
          JSON.stringify(afterFirst.traversals),
        ) as ArcTraversalSet;
        const mapState = Object.values(revived[0]!.frame.actionStates).find(
          (state) => state?.kind === "map" && state.map,
        );
        if (mapState?.kind !== "map" || !mapState.map) {
          throw new Error("expected a persisted map arena");
        }
        corrupt(mapState.map);

        expect(() => runtime.start(revived, () => EMPTY_DIALOG)).toThrow(
          message,
        );
      },
    );

    it("round-trips span-backed enter links while a member's child is blocked", () => {
      const { createRuntime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  nums.$set(["x"]);
  nums.$map(
    () => {
      $enter(newcopy(Op), {
        args: { input: span.item, index: span.index },
        returns: { output: span.result },
      });
    },
    out,
  );
  function Op(args = { input: Str(), index: Index() }, returns = { output: Str() }) {
    let answer = Str();
    $observeOrAsk(answer);
    this.effects = () => {
      returns.output.$set(answer);
    };
  }
}
`,
        "map-json-restart-enter-arc",
      );

      expect(brief.observations).toHaveLength(1);

      const revived = JSON.parse(
        JSON.stringify(brief.traversals),
      ) as ArcTraversalSet;
      const runtime = createRuntime();
      const child = revived[0]!.ephemeralChildren[0]!;
      expect(child.enterChannels.args).toEqual({
        input: { kind: "value", value: "x" },
        index: { kind: "value", value: 0 },
      });
      expect(child.enterChannels.returns.output).toMatchObject({
        kind: "spanResult",
      });
      const revivedBrief = startRun(runtime, revived, EMPTY_DIALOG);
      expect(revivedBrief.observations).toHaveLength(1);

      const done = progressTerminal(runtime, revivedBrief, {
        move: "proceed",
        observations: {
          [revivedBrief.observations[0]!.id]: {
            status: "resolved",
            value: "deep",
          },
        },
      });

      expect(rootTraversal(done).cells.out).toEqual(["deep"]);
    });

    it("preserves a span.result staged before a block across a JSON round-trip", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  let gate = Bool();
  nums.$set(["kept"]);
  nums.$map(() => {
    span.result.$set(span.item);
    $observeOrAsk(gate);
  }, out);
}
`,
        "map-json-staged-arc",
      );

      expect(brief.observations).toHaveLength(1);
      const revived = JSON.parse(
        JSON.stringify(brief.traversals),
      ) as ArcTraversalSet;
      const revivedBrief = actionProgress(
        runtime.start(revived, () => EMPTY_DIALOG),
      );
      const done = progressTerminal(runtime, revivedBrief, {
        move: "proceed",
        observations: {
          [revivedBrief.observations[0]!.id]: {
            status: "resolved",
            value: true,
          },
        },
      });

      // The staged output survived serialization in the arena, not just in
      // memory.
      expect(rootTraversal(done).cells.out).toEqual(["kept"]);
    });

    it("preserves a staged result while an instruction awaits application across a JSON round-trip", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  nums.$set(["kept"]);
  nums.$map(() => {
    span.result.$set(span.item);
    $instruct(\`apply member\`);
  }, out);
}
`,
        "map-json-instruction-ack-arc",
      );

      expect(rootTraversal(brief).cells.out).toBeUndefined();
      const instructionId = brief.instructions[0]!.id;
      const revived = JSON.parse(
        JSON.stringify(brief.traversals),
      ) as ArcTraversalSet;
      const revivedBrief = actionProgress(
        runtime.start(revived, () => EMPTY_DIALOG),
      );

      expect(revivedBrief.instructions.map((item) => item.id)).toEqual([
        instructionId,
      ]);
      expect(rootTraversal(revivedBrief).cells.out).toBeUndefined();

      const done = progressTerminal(runtime, revivedBrief, {
        move: "proceed",
        instructions: appliedInstructions(revivedBrief),
      });
      expect(rootTraversal(done).cells.out).toEqual(["kept"]);
    });
  });

  describe("map.re-entry", () => {
    it("re-reads an args-channel receiver on a forgetful re-entry of the mapping node", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let again = Bool();
  nums.$set(["a"]);
  $enter(Worker, { args: { items: nums } });
  $observeOrAsk(again);
  if (again == true) {
    nums.$set(["a", "b"]);
    $enter(forgetful(Worker), { args: { items: nums } });
  }
  function Worker(args = { items: Array(Str()) }) {
    let out = Array(Str());
    args.items.$map(() => span.result.$set(span.item), out);
  }
}
`,
        "map-forgetful-reentry-arc",
      );

      // First entry mapped the one-element channel.
      expect(
        ownedChild(rootTraversal(brief), "Main.Worker")?.cells.out,
      ).toEqual(["a"]);

      const reentered = progressTerminal(runtime, brief, {
        move: "proceed",
        observations: {
          [brief.observations[0]!.id]: { status: "resolved", value: true },
        },
      });

      // The forgetful re-entry cleared the frame, so the $map re-read the grown
      // channel rather than reusing the first entry's completion.
      expect(
        ownedChild(rootTraversal(reentered), "Main.Worker")?.cells.out,
      ).toEqual(["a", "b"]);
    });
  });

  describe("map.struct-fields", () => {
    it("maps a Struct field receiver into a sibling field and keeps the other fields", () => {
      const { brief } = runTerminal(
        `
"arc";
function Main() {
  let req = Struct({ tags: Array(Str()), labels: Array(Str()), owner: Str() });
  req.$set({ tags: ["a", "b"], labels: ["old"], owner: "o" });
  req.tags.$map(() => span.result.$set(span.item), req.labels);
}
`,
        "map-struct-field-sibling-arc",
      );

      expect(rootTraversal(brief).cells.req).toEqual({
        tags: ["a", "b"],
        labels: ["a", "b"],
        owner: "o",
      });
    });

    it.each([
      ["a mapped input", '["p"]'],
      ["an empty input", "[]"],
    ])(
      "rejects a field results commit into an unset Struct for %s",
      (_case, input) => {
        const { brief } = runTerminal(
          `
"arc";
function Main() {
  let xs = Array(Str());
  let req = Struct({ labels: Array(Str()), owner: Str() });
  xs.$set(${input});
  xs.$map(() => span.result.$set(span.item), req.labels);
}
`,
          "map-struct-field-unset-arc",
        );

        expect(brief.outcome).toBe("poisoned");
        expect(brief.issues).toContainEqual(
          expect.objectContaining({
            kind: "poisoned-traversal",
            reasonCode: "unset-value",
          }),
        );
        expect(rootTraversal(brief).cells.req).toBeUndefined();
      },
    );

    it("maps an array field of a Struct args channel", () => {
      const { brief } = runTerminal(
        `
"arc";
function Main() {
  let req = Struct({ tags: Array(Str()) });
  let out = Array(Str());
  req.$set({ tags: ["x", "y"] });
  $enter(Child, { args: { req }, returns: { out } });
  function Child(args = { req: Struct({ tags: Array(Str()) }) }, returns = { out: Array(Str()) }) {
    let copied = Array(Str());
    args.req.tags.$map(() => span.result.$set(span.item), copied);
    this.effects = () => {
      returns.out.$set(copied);
    };
  }
}
`,
        "map-struct-channel-field-arc",
      );

      expect(rootTraversal(brief).cells.out).toEqual(["x", "y"]);
    });

    it("resumes a blocked member across a JSON round-trip and commits field results", () => {
      const { createRuntime, runtime, brief } = run(
        `
"arc";
function Main() {
  let req = Struct({ tags: Array(Str()), labels: Array(Str()) });
  let label = Str();
  req.$set({ tags: ["p", "q"], labels: [] });
  req.tags.$map(() => {
    $observeOrAsk(label);
    span.result.$set(label);
  }, req.labels);
}
`,
        "map-struct-field-json-restart-arc",
      );
      const afterFirst = progressBrief(runtime, brief, {
        move: "proceed",
        observations: {
          [brief.observations[0]!.id]: { status: "resolved", value: "P" },
        },
      });
      const revived = JSON.parse(
        JSON.stringify(afterFirst.traversals),
      ) as ArcTraversalSet;
      const mapState = Object.values(revived[0]!.frame.actionStates).find(
        (state) => state?.kind === "map" && state.map,
      );
      expect(mapState?.kind === "map" && mapState.map?.results).toBe(
        "req.labels",
      );
      const fresh = createRuntime();
      const revivedBrief = actionProgress(
        fresh.start(revived, () => EMPTY_DIALOG),
      );

      const done = progressTerminal(fresh, revivedBrief, {
        move: "proceed",
        observations: {
          [revivedBrief.observations[0]!.id]: {
            status: "resolved",
            value: "Q",
          },
        },
      });

      expect(rootTraversal(done).cells.req).toEqual({
        tags: ["p", "q"],
        labels: ["P", "Q"],
      });
    });

    it("maps Struct elements through a newcopy child that reads their fields", () => {
      const { brief } = runTerminal(
        `
"arc";
function Main() {
  let people = Array(Struct({ name: Str(), age: Num() }));
  let names = Array(Str());
  people.$set([{ name: "Ann", age: 30 }, { name: "Bo", age: 4 }]);
  people.$map(() => {
    $enter(newcopy(Name), { args: { person: span.item }, returns: { name: span.result } });
  }, names);
  function Name(args = { person: Struct({ name: Str(), age: Num() }) }, returns = { name: Str() }) {
    this.effects = () => {
      returns.name.$set(args.person.name);
    };
  }
}
`,
        "map-struct-elements-arc",
      );

      expect(rootTraversal(brief).cells.names).toEqual(["Ann", "Bo"]);
    });

    it("reads span.item fields directly in a callback", () => {
      const { brief } = runTerminal(
        `
"arc";
function Main() {
  let people = Array(Struct({ name: Str(), pets: Array(Str()) }));
  let lines = Array(Str());
  people.$set([{ name: "Ann", pets: ["cat"] }, { name: "Bo", pets: [] }]);
  people.$map(() => {
    if (span.item.pets.length > 0) {
      span.result.$set(\`\${span.item.name} has \${span.item.pets[0]}\`);
    } else {
      span.result.$set(span.item.name);
    }
  }, lines);
}
`,
        "map-span-item-fields-arc",
      );

      expect(rootTraversal(brief).cells.lines).toEqual(["Ann has cat", "Bo"]);
    });

    const structSource = (statement: string) => `
"arc";
function Main() {
  let req = Struct({ tags: Array(Str()), labels: Array(Str()), owner: Str() });
  let other = Struct({ tags: Array(Str()) });
  req.tags.$set(["a"]);
  ${statement}
}
`;

    it("allows a callback to write a sibling of its Struct field receiver", () => {
      expect(() =>
        parse(
          structSource(
            `req.tags.$map(() => { req.owner.$set(span.item); span.result.$set(span.item); }, req.labels);`,
          ),
        ),
      ).not.toThrow();
    });

    it.each([
      ["the receiver field", `req.tags.$set(["b"]);`],
      [
        "the receiver's Struct",
        `req.$set({ tags: [], labels: [], owner: "" });`,
      ],
      ["a receiver element", `req.tags[0].$set("b");`],
    ])("rejects a callback write to %s", (_label, write) => {
      expect(() =>
        parse(structSource(`req.tags.$map(() => { ${write} });`)),
      ).toThrow(/MAP_RECEIVER_WRITE/);
    });

    it.each([
      ["a non-array field", `req.owner`, /MAP_RESULTS_NON_ARRAY/],
      ["an undeclared field", `req.missing`, /has no declared field "missing"/],
      [
        "a channel field",
        `args.req.tags`,
        /\$map results must be an array cell or a Struct cell field/,
      ],
      [
        "an expression",
        `[]`,
        /\$map results must be an array cell or a Struct cell field/,
      ],
    ])("rejects results naming %s", (_label, results, message) => {
      expect(() =>
        parse(
          structSource(
            `req.tags.$map(() => span.result.$set(span.item), ${results});`,
          ),
        ),
      ).toThrow(message);
    });
  });

  describe("map.rejections", () => {
    const mapSource = (callbackAndResults: string) => `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  let inner = Array(Str());
  nums.$set(["a"]);
  ${callbackAndResults}
  function Op(args = { input: Str() }, returns = { output: Str() }) {
    this.effects = () => {
      returns.output.$set(args.input);
    };
  }
}
`;

    it("rejects a nested $map", () => {
      expect(() =>
        parse(
          mapSource(
            `nums.$map(() => { inner.$map(() => span.result.$set(span.item), out); }, out);`,
          ),
        ),
      ).toThrow(/MAP_NESTED/);
    });

    it("rejects a cell declaration in a $map callback", () => {
      expect(() =>
        parse(mapSource(`nums.$map(() => { let local = Bool(); });`)),
      ).toThrow("Cell declarations are only allowed directly in a node body");
    });

    it("rejects a non-newcopy enter target in the callback", () => {
      expect(() =>
        parse(
          mapSource(
            `nums.$map(() => { $enter(Op, { args: { input: span.item }, returns: { output: span.result } }); }, out);`,
          ),
        ),
      ).toThrow(/MAP_ENTER_NOT_NEWCOPY/);
    });

    it("rejects a non-newcopy enter target nested inside a callback invoke", () => {
      expect(() =>
        parse(
          mapSource(
            `nums.$map(() => { invoke(() => { $enter(Op, { args: { input: span.item }, returns: { output: span.result } }); }); }, out);`,
          ),
        ),
      ).toThrow(/MAP_ENTER_NOT_NEWCOPY/);
    });

    it("rejects a write to the receiver inside the callback", () => {
      expect(() =>
        parse(
          mapSource(
            `nums.$map(() => { nums.$set(["z"]); span.result.$set(span.item); }, out);`,
          ),
        ),
      ).toThrow(/MAP_RECEIVER_WRITE/);
    });

    it("rejects an element write to the receiver inside the callback", () => {
      expect(() =>
        parse(
          mapSource(
            `nums.$map(() => { nums[span.index].$set(span.item); span.result.$set(span.item); }, out);`,
          ),
        ),
      ).toThrow(/MAP_RECEIVER_WRITE/);
    });

    it("rejects span.result in a forEach $map", () => {
      expect(() =>
        parse(mapSource(`nums.$map(() => { span.result.$set(span.item); });`)),
      ).toThrow(/MAP_SPAN_RESULT_NO_RESULTS/);
    });

    it("rejects span.result bound as an args source", () => {
      expect(() =>
        parse(
          mapSource(
            `nums.$map(() => { $enter(newcopy(Op), { args: { input: span.result }, returns: { output: span.result } }); }, out);`,
          ),
        ),
      ).toThrow(/span\.result.*args source/);
    });

    it.each(["item", "index"])(
      "map.rejections rejects span.%s as a returns sink",
      (member) => {
        expect(() =>
          parse(
            mapSource(
              `nums.$map(() => { $enter(newcopy(Op), { args: { input: span.item }, returns: { output: span.${member} } }); }, out);`,
            ),
          ),
        ).toThrow(`cannot bind span.${member} to a returns sink`);
      },
    );

    it("rejects an $unset of the receiver inside the callback", () => {
      expect(() =>
        parse(
          mapSource(
            `nums.$map(() => { nums.$unset(); span.result.$set(span.item); }, out);`,
          ),
        ),
      ).toThrow(/MAP_RECEIVER_WRITE/);
    });

    it("rejects an observation of the receiver inside the callback", () => {
      expect(() =>
        parse(
          mapSource(
            `nums.$map(() => { $observe(nums); span.result.$set(span.item); }, out);`,
          ),
        ),
      ).toThrow(/MAP_RECEIVER_WRITE/);
    });

    it("rejects a callback enter that sinks a return into the receiver", () => {
      expect(() =>
        parse(
          mapSource(
            `nums.$map(() => { $enter(newcopy(Op), { args: { input: span.item }, returns: { output: nums } }); }, out);`,
          ),
        ),
      ).toThrow(/MAP_RECEIVER_WRITE/);
    });

    it("rejects a forEach callback that binds span.result as a return sink", () => {
      expect(() =>
        parse(
          mapSource(
            `nums.$map(() => { $enter(newcopy(Op), { args: { input: span.item }, returns: { output: span.result } }); });`,
          ),
        ),
      ).toThrow(/MAP_SPAN_RESULT_NO_RESULTS/);
    });

    it("rejects a span.item read outside a $map callback", () => {
      expect(() =>
        parse(
          `
"arc";
function Main() {
  let x = Str();
  x.$set(span.item);
}
`,
        ),
      ).toThrow(/SPAN_OUTSIDE_MAP/);
    });

    it("rejects a span.result write outside a $map callback", () => {
      expect(() =>
        parse(
          `
"arc";
function Main() {
  span.result.$set("x");
}
`,
        ),
      ).toThrow(/SPAN_OUTSIDE_MAP/);
    });

    it("rejects a span binding in an $enter outside a $map callback", () => {
      expect(() =>
        parse(
          `
"arc";
function Main() {
  $enter(newcopy(Op), { args: { input: span.item } });
  function Op(args = { input: Str() }) {}
}
`,
        ),
      ).toThrow(/SPAN_OUTSIDE_MAP/);
    });
  });

  describe("map.span-types", () => {
    it("rejects assigning span.item to a cell of an incompatible kind", () => {
      expect(() =>
        parse(
          `
"arc";
function Main() {
  let arr = Array(Str());
  let out = Array(Str());
  let n = Num();
  arr.$set(["a"]);
  arr.$map(() => { n.$set(span.item); span.result.$set(span.item); }, out);
}
`,
        ),
      ).toThrow(/SPAN_TYPE/);
    });

    it("checks span.item against a decorated target's element type", () => {
      expect(() =>
        parse(
          `
"arc";
function Main() {
  let arr = Array(Str());
  let out = Array(Str());
  let nums = Array(Num());
  arr.$set(["a"]);
  nums.$set([0]);
  arr.$map(() => {
    nums[0].$set(span.item);
    span.result.$set(span.item);
  }, out);
}
`,
        ),
      ).toThrow(/SPAN_TYPE/);
    });

    it("rejects a span.result write whose value kind mismatches the results element", () => {
      expect(() =>
        parse(
          `
"arc";
function Main() {
  let arr = Array(Str());
  let out = Array(Num());
  arr.$set(["a"]);
  arr.$map(() => span.result.$set(span.item), out);
}
`,
        ),
      ).toThrow(/SPAN_TYPE/);
    });

    it("rejects a span.result write of a literal of the wrong kind", () => {
      expect(() =>
        parse(
          `
"arc";
function Main() {
  let arr = Array(Str());
  let out = Array(Str());
  arr.$set(["a"]);
  arr.$map(() => span.result.$set(0), out);
}
`,
        ),
      ).toThrow(/SPAN_TYPE/);
    });

    it("rejects binding span.item into a child arg of an incompatible type", () => {
      expect(() =>
        parse(
          `
"arc";
function Main() {
  let arr = Array(Str());
  let out = Array(Str());
  arr.$set(["a"]);
  arr.$map(
    () => {
      $enter(newcopy(Op), {
        args: { n: span.item },
        returns: { output: span.result },
      });
    },
    out,
  );
  function Op(args = { n: Num() }, returns = { output: Str() }) {
    this.effects = () => {
      returns.output.$set("x");
    };
  }
}
`,
        ),
      ).toThrow(/incompatible/i);
    });

    it("accepts a span.index numeric value into numeric results", () => {
      const { brief } = runTerminal(
        `
"arc";
function Main() {
  let arr = Array(Str());
  let out = Array(Num());
  arr.$set(["a", "b"]);
  arr.$map(() => span.result.$set(span.index), out);
}
`,
        "map-span-index-ranged-arc",
      );

      // span.index (Index) is numeric, so it writes a numeric results cell.
      expect(rootTraversal(brief).cells.out).toEqual([0, 1]);
    });
  });

  describe("map.deflection-caught", () => {
    it("clears the arena when a member deflects and the node catch re-reaches a virgin map", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let topic = Bool();
  let caught = Bool();
  nums.$set(["x"]);
  this.catchDeflection = () => {
    caught.$set(true);
    return true;
  };
  nums.$map(() => {
    $observeOrAsk(topic);
  });
}
`,
        "map-deflect-caught-arc",
      );

      expect(brief.observations).toHaveLength(1);

      const caughtBrief = progressBrief(runtime, brief, { move: "deflect" });

      // The member deflection crossed the $map and cleared the arena; Main's
      // catch fired and the post-catch re-walk re-reached a virgin map, which
      // re-ran the member and blocked at its observation again.
      expect(rootTraversal(caughtBrief).cells.caught).toBe(true);
      expect(caughtBrief.observations).toHaveLength(1);
    });
  });

  describe("map.deflection-uncaught", () => {
    it("deflects the node with no commit when a member deflection is not caught", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  let topic = Str();
  nums.$set(["x"]);
  nums.$map(() => {
    $observeOrAsk(topic);
    span.result.$set(topic);
  }, out);
}
`,
        "map-deflect-uncaught-arc",
      );

      expect(brief.observations).toHaveLength(1);

      const deflected = progressTerminal(runtime, brief, { move: "deflect" });

      // No catch: the node deflects and the arc suspends with no output commit.
      expect(rootTraversal(deflected).phase).toBe("suspended");
      expect(rootTraversal(deflected).cells.out).toBeUndefined();
    });
  });

  describe("map.deflection-full-clear", () => {
    it("discards already-terminal members when a later member deflects", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let topic = Str();
  let caught = Bool();
  nums.$set(["x", "y"]);
  this.catchDeflection = () => {
    caught.$set(true);
    return true;
  };
  nums.$map(() => {
    $observeOrAsk(topic);
  });
}
`,
        "map-deflect-full-clear-arc",
      );

      // Member 0 blocks; resolving it terminalizes member 0 and member 1 blocks.
      const afterFirst = progressBrief(runtime, brief, {
        move: "proceed",
        observations: {
          [brief.observations[0]!.id]: { status: "resolved", value: "a" },
        },
      });
      expect(afterFirst.observations).toHaveLength(1);

      // Deflecting member 1 clears the whole arena — member 0's terminal row
      // included — and Main's catch re-reaches a virgin map at member 0.
      const caughtBrief = progressBrief(runtime, afterFirst, {
        move: "deflect",
      });
      expect(rootTraversal(caughtBrief).cells.caught).toBe(true);
      expect(caughtBrief.observations).toHaveLength(1);

      // Resolving the re-run member 0 makes member 1 run again: a preserved
      // terminal would have jumped straight to member 1 and completed here.
      const afterReRun = progressBrief(runtime, caughtBrief, {
        move: "proceed",
        observations: {
          [caughtBrief.observations[0]!.id]: { status: "resolved", value: "a" },
        },
      });
      expect(afterReRun.observations).toHaveLength(1);
    });

    it("re-reads a receiver the catch replaced when the map restarts", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Bool());
  let topic = Bool();
  nums.$set(["x"]);
  this.catchDeflection = () => {
    nums.$set(["y", "z"]);
    return true;
  };
  nums.$map(() => {
    $observeOrAsk(topic);
    span.result.$set(topic);
  }, out);
}
`,
        "map-deflect-receiver-mutate-arc",
      );

      // Deflect member 0; the catch replaces the receiver and restarts the map.
      const caught = progressBrief(runtime, brief, { move: "deflect" });
      expect(caught.observations).toHaveLength(1);
      const m0 = progressBrief(runtime, caught, {
        move: "proceed",
        observations: {
          [caught.observations[0]!.id]: { status: "resolved", value: true },
        },
      });
      expect(m0.observations).toHaveLength(1);
      const m1 = progressTerminal(runtime, m0, {
        move: "proceed",
        observations: {
          [m0.observations[0]!.id]: { status: "resolved", value: true },
        },
      });

      // Two outputs prove the restart used the replaced two-element list, not a
      // stale one-element pin from the first attempt.
      expect(rootTraversal(m1).cells.out).toEqual([true, true]);
    });

    it("keeps earlier members' cell writes applied after the arena is abandoned", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  let topic = Str();
  let witness = Str();
  nums.$set(["x", "y"]);
  nums.$map(() => {
    $observeOrAsk(topic);
    witness.$set(topic);
    span.result.$set(topic);
  }, out);
}
`,
        "map-deflect-effects-persist-arc",
      );

      // Member 0 writes witness and terminalizes; member 1 deflects uncaught.
      const afterFirst = progressBrief(runtime, brief, {
        move: "proceed",
        observations: {
          [brief.observations[0]!.id]: { status: "resolved", value: "kept" },
        },
      });
      const deflected = progressTerminal(runtime, afterFirst, {
        move: "deflect",
      });

      // Abandoning the arena clears its bookkeeping, not member 0's cell write.
      expect(rootTraversal(deflected).cells.witness).toBe("kept");
      expect(rootTraversal(deflected).cells.out).toBeUndefined();
    });

    it("keeps an earlier member's resolved host call after the arena is abandoned", () => {
      const { runtime, brief } = run(
        `
"arc";
import Memoir from "host:memoir";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  let gate = Bool();
  nums.$set(["x", "y"]);
  nums.$map(
    () => {
      if (span.index == 1) {
        $observeOrAsk(gate);
      } else {
        $enter(newcopy(Op), {
          args: { input: span.item },
          returns: { output: span.result },
        });
      }
    },
    out,
  );
  function Op(args = { input: Str() }, returns = { output: Str() }) {
    this.effects = () => {
      Memoir.facts.$apply(\`applied\`);
      returns.output.$set(args.input);
    };
  }
}
`,
        "map-deflect-host-call-arc",
      );

      // Member 0 enters Op, whose effects emit the host call.
      expect(brief.hostCalls.map((call) => call.arguments[0])).toEqual([
        "applied",
      ]);

      // Apply it: member 0's child covers and member 1 reaches its observation.
      const member1 = progressBrief(runtime, brief, {
        move: "proceed",
        hostCalls: resolvedHostCalls(brief),
      });
      expect(member1.observations).toHaveLength(1);

      // Deflect member 1 (which entered nothing): the arena is abandoned, but
      // member 0's resolved host call is neither re-emitted nor rolled back.
      const deflected = progressTerminal(runtime, member1, { move: "deflect" });
      expect("hostCalls" in deflected).toBe(false);
    });

    it("aborts the map when a deflection escapes an entered child", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  let caught = Bool();
  nums.$set(["x"]);
  this.catchDeflection = () => {
    caught.$set(true);
    return true;
  };
  nums.$map(
    () => {
      $enter(newcopy(Op), {
        args: { input: span.item },
        returns: { output: span.result },
      });
    },
    out,
  );
  function Op(args = { input: Str() }, returns = { output: Str() }) {
    let topic = Bool();
    $observeOrAsk(topic);
    this.effects = () => {
      returns.output.$set(args.input);
    };
  }
}
`,
        "map-deflect-child-arc",
      );

      expect(brief.observations).toHaveLength(1);
      const caughtBrief = progressBrief(runtime, brief, { move: "deflect" });

      // Op does not catch: the deflection crosses the enter, the member, and the
      // $map, clears the arena, and Main's catch fires.
      expect(rootTraversal(caughtBrief).cells.caught).toBe(true);
    });

    it("canonicalizes the deflection through the callback so escaped matches the authored target", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  let matched = Bool();
  nums.$set(["x"]);
  this.catchDeflection = () => {
    if (this.deflection.escaped(Op)) {
      matched.$set(true);
    }
    return true;
  };
  nums.$map(
    () => {
      $enter(newcopy(Op), {
        args: { input: span.item },
        returns: { output: span.result },
      });
    },
    out,
  );
  function Op(args = { input: Str() }, returns = { output: Str() }) {
    let topic = Bool();
    $observeOrAsk(topic);
    this.effects = () => {
      returns.output.$set(args.input);
    };
  }
}
`,
        "map-deflect-escaped-arc",
      );

      expect(brief.observations).toHaveLength(1);
      const caughtBrief = progressBrief(runtime, brief, { move: "deflect" });

      // `from` canonicalizes through the callback's newcopy(Op) to the authored
      // target, so escaped(Op) matches in the node's catch.
      expect(rootTraversal(caughtBrief).cells.matched).toBe(true);
    });

    it("keeps the member running when the entered child catches its own deflection", () => {
      const { runtime, brief } = run(
        `
"arc";
function Main() {
  let nums = Array(Str());
  let out = Array(Str());
  nums.$set(["x"]);
  nums.$map(
    () => {
      $enter(newcopy(Op), {
        args: { input: span.item },
        returns: { output: span.result },
      });
    },
    out,
  );
  function Op(args = { input: Str() }, returns = { output: Str() }) {
    let topic = Bool();
    this.catchDeflection = () => {
      return true;
    };
    $observeOrAsk(topic);
    this.effects = () => {
      returns.output.$set(args.input);
    };
  }
}
`,
        "map-deflect-child-caught-arc",
      );

      expect(brief.observations).toHaveLength(1);
      const afterDeflect = progressBrief(runtime, brief, { move: "deflect" });

      // Op catches its own deflection, re-walks, and re-blocks on its
      // observation; the member stays open and the $map has not aborted.
      expect(afterDeflect.observations).toHaveLength(1);
      expect(rootTraversal(afterDeflect).cells.out).toBeUndefined();

      // Resolving that observation lets Op cover; its return reaches span.result
      // and the $map completes, so the recovered member still contributes.
      const resolved = progressTerminal(runtime, afterDeflect, {
        move: "proceed",
        observations: {
          [afterDeflect.observations[0]!.id]: {
            status: "resolved",
            value: true,
          },
        },
      });
      expect(rootTraversal(resolved).cells.out).toEqual(["x"]);
    });
  });
});

describe("Union map members", () => {
  it("union.map uses pinned input values across restoration and commits a complete previously unset result", () => {
    const source = "union-map-restore";
    const document = parse(`"arc"; function Main() {
      let items = Array(Union([Num(), Enum(["none"])])); let output = Array(Union([Num(), Enum(["none"])])); let gate = Bool();
      items.$set([9, "none"]);
      items.$map(() => { $observeOrAsk(gate); if (span.item != "none") { span.result.$set(span.item + 1); } else { span.result.$set("none"); } }, output);
    }`);
    const runtime = new Runtime().add(source, document).init();
    const seeded = runtime.newTraversal(arc(source, "Main"));
    seeded.phase = "entered";
    const first = startRun(runtime, [seeded], EMPTY_DIALOG);
    expect(rootTraversal(first).cells.output).toBeUndefined();
    const snapshot = JSON.parse(
      JSON.stringify(first.traversals),
    ) as ArcTraversalSet;
    for (const corrupt of [
      (map: MapActionState) => {
        map.pinnedInput = [true];
      },
      (map: MapActionState) => {
        map.terminals = [true];
      },
      (map: MapActionState) => {
        map.staged = { set: true, value: true };
      },
    ]) {
      const invalid = JSON.parse(JSON.stringify(snapshot)) as ArcTraversalSet;
      const state = Object.values(invalid[0]!.frame.actionStates).find(
        (state) => state?.kind === "map",
      );
      if (state?.kind !== "map" || !state.map)
        throw new Error("Expected a suspended map");
      corrupt(state.map);
      expect(() => runtime.start(invalid, () => EMPTY_DIALOG)).toThrow(
        /Invalid persisted traversal state/,
      );
    }
    snapshot[0]!.cells.items = [100, 200];
    const rebuilt = new Runtime().add(source, document).init();
    const resumed = startRun(rebuilt, snapshot, EMPTY_DIALOG);
    const next = progressBrief(rebuilt, resumed, {
      move: "proceed",
      observations: {
        [resumed.observations[0]!.id]: { status: "resolved", value: true },
      },
    });
    expect(rootTraversal(next).cells.output).toBeUndefined();
    const done = progressTerminal(rebuilt, next, {
      move: "proceed",
      observations: {
        [next.observations[0]!.id]: { status: "resolved", value: true },
      },
    });
    expect(rootTraversal(done).cells.output).toEqual([10, "none"]);
  });

  it("union.map preserves span binding directions and requires every output member", () => {
    const { brief } = runTerminal(
      `"arc"; function Main() {
      let items = Array(Num()); let output = Array(Union([Num(), Str()])); items.$set([9, 10]);
      items.$map(() => { $enter(newcopy(Op), { args: { value: span.item }, returns: { value: span.result } }); }, output);
      function Op(args = { value: Union([Num(), Str()]) }, returns = { value: Num() }) { this.effects = () => { returns.value.$set(args.value); }; }
    }`,
      "union-map-bindings",
    );
    expect(rootTraversal(brief).cells.output).toEqual([9, 10]);
    expect(() =>
      parse(
        `"arc"; function Main() { let items = Array(Union([Num(), Str()])); items.$map(() => { $enter(newcopy(Op), { args: { value: span.item } }); }); function Op(args = { value: Num() }) {} }`,
      ),
    ).toThrow(/ENTER_CHANNEL_INCOMPATIBLE/);
    const missing = runTerminal(
      `"arc"; function Main() { let items = Array(Union([Num(), Str()])); let output = Array(Union([Num(), Str()])); items.$set([9]); items.$map(() => {}, output); }`,
      "union-map-missing",
    );
    expect(missing.brief.issues.length).toBeGreaterThan(0);
    expect(rootTraversal(missing.brief).cells.output).toBeUndefined();
  });
});

it("map.value-transform retains the old receiver until its last member commits", () => {
  const { runtime, createRuntime, brief } = run(
    `"arc"; function Main() {
    let rows = Array(Struct({ name: Str() }));
    let answer = Str();
    rows.$set([{name:"a"}, {name:"b"}]);
    rows.$map(() => {
      span.result.$set({name: fmt(span.index)});
      if (span.index == 1) { $observeOrAsk(answer); }
    }, rows);
  }`,
    "same-receiver",
  );
  expect(rootTraversal(brief).cells.rows).toEqual([
    { name: "a" },
    { name: "b" },
  ]);
  const arena = Object.values(rootTraversal(brief).frame.actionStates).find(
    (state) => state?.kind === "map",
  );
  if (arena?.kind !== "map" || !arena.map)
    throw new Error("Expected second pending member");
  expect(arena.map.pinnedInput).toEqual([{ name: "a" }, { name: "b" }]);
  expect(arena.map.terminals).toEqual([{ name: "0" }]);
  expect(arena.map.staged).toMatchObject({ set: true, value: { name: "1" } });
  const saved = JSON.parse(JSON.stringify(brief.traversals));
  const retry = progressBrief(runtime, brief, { move: "proceed" });
  Object.assign(arena.map.pinnedInput[0]!, { name: "changed input" });
  Object.assign(arena.map.terminals[0]!, { name: "changed output" });
  if (!arena.map.staged?.set) throw new Error("Expected a staged record");
  Object.assign(arena.map.staged.value!, { name: "changed staged" });
  const nextArena = Object.values(rootTraversal(retry).frame.actionStates).find(
    (state) => state?.kind === "map",
  );
  expect(nextArena).toMatchObject({
    map: {
      pinnedInput: [{ name: "a" }, { name: "b" }],
      terminals: [{ name: "0" }],
      staged: { value: { name: "1" } },
    },
  });
  const fresh = createRuntime();
  const restored = startRun(fresh, saved, EMPTY_DIALOG);
  const done = progressTerminal(fresh, restored, {
    move: "proceed",
    observations: {
      [restored.observations[0]!.id]: { status: "resolved", value: "go" },
    },
  });
  expect(rootTraversal(done).cells.rows).toEqual([
    { name: "0" },
    { name: "1" },
  ]);
  const deflected = progressTerminal(fresh, restored, { move: "deflect" });
  expect(deflected.outcome).toBe("deflected");
  expect(rootTraversal(deflected).cells.rows).toEqual([
    { name: "a" },
    { name: "b" },
  ]);
});

it.each(["$map", "$filterMap"])(
  "map.json-restart rejects retained output in an effects-only %s",
  (method) => {
    const { createRuntime, brief } = run(
      `"arc"; function Main() {
    let values = Array(Str()); let ready = Bool();
    values.$set(["a","b"]); values.${method}(() => { if (span.index == 1) { $observe(ready); } });
  }`,
      "effects-only-corruption",
    );
    const saved = JSON.parse(
      JSON.stringify(brief.traversals),
    ) as ArcTraversalSet;
    const state = Object.values(saved[0]!.frame.actionStates).find(
      (state) => state?.kind === "map",
    );
    if (state?.kind !== "map" || !state.map) throw new Error("Missing arena");
    expect(state.map.nextIndex).toBe(1);
    state.map.terminals.push("unexpected");
    expect(() => createRuntime().start(saved, () => EMPTY_DIALOG)).toThrow(
      /Invalid persisted traversal state/,
    );
  },
);
