import { expect, it } from "vitest";
import { parse } from "../src/parser/index.js";
import {
  appliedInstructions,
  arc,
  EMPTY_DIALOG,
  progressBrief,
  progressTerminal,
  rootTraversal,
  startRun,
  startTrigger,
  TestRuntime,
} from "./helpers.js";

function setup(body: string) {
  const doc = parse(`"arc"; function Main(){${body}}`);
  const runtime = new TestRuntime()
    .add("batch-test", JSON.parse(JSON.stringify(doc)))
    .init();
  const root = runtime.newTraversal(arc("batch-test", "Main"));
  root.phase = "entered";
  const first = startRun(runtime, [root], EMPTY_DIALOG);
  const freshRuntime = () => new TestRuntime().add("batch-test", doc).init();
  const restore = (brief: typeof first) =>
    startRun(
      freshRuntime(),
      JSON.parse(JSON.stringify(brief.traversals)),
      EMPTY_DIALOG,
    );
  return { runtime, first, restore, freshRuntime };
}
it("act.batch restricts direct members and validates public documents", () => {
  for (const member of [
    "",
    "...a",
    "[$observe(a)]",
    "() => $observe(a)",
    "batch($instruct('nested'))",
    "a.$set(true)",
    "$enter(Main)",
    "$instructLoop('x')",
    "$observe(missing)",
    "$observe({})",
    "$instruct('x',{deflectWhen:()=>{$instruct('y');}})",
  ]) {
    expect(() => setup(`let a=Bool(); batch(${member});`)).toThrow();
  }
  expect(() => setup("let batch=Str();")).toThrow();
  const doc = parse(
    '"arc";function Main(){batch($instruct("a"),$instructLoop("b",{resolveWhen:"b?"}));}',
  );
  const statement = doc.roots[0]!.statements[0]!;
  if (statement.kind !== "batch") throw Error();
  expect(new Set(statement.members.map((m) => m.id)).size).toBe(2);
  for (const members of [
    [],
    [statement],
    [{ ...statement.members[1], resolveWhen: undefined }],
  ]) {
    expect(() =>
      new TestRuntime()
        .add(
          "bad",
          JSON.parse(
            JSON.stringify({
              ...doc,
              roots: [
                { ...doc.roots[0]!, statements: [{ ...statement, members }] },
              ],
            }),
          ),
        )
        .init(),
    ).toThrow();
  }
});
it("act.batch advances independent loops and joins before publication", () => {
  const { first, runtime } = setup(`let sources=Bool();
 batch($instruct("Outline"),$instructLoop("Research",{resolveWhen:()=>{if(judge("Complete?")){$observe(sources,"Verified?",{hostParams:{workerRole:"auditor"}});return sources==true;}return false;}}),$instructLoop("Revise",{resolveWhen:"Ready?"}));
 $instruct("Publish");`);
  expect(first.instructions.map((i) => i.text)).toEqual([
    "Outline",
    "Research",
    "Revise",
  ]);
  expect(first.judgments).toHaveLength(2);
  const checks = progressBrief(runtime, first, {
    move: "proceed",
    instructions: appliedInstructions(first),
  });
  expect(checks.instructions.map((i) => i.phase)).toEqual([
    "postcheck",
    "postcheck",
  ]);
  const r = checks.judgments[0]!.id,
    w = checks.judgments[1]!.id;
  for (const order of [
    [r, w],
    [w, r],
  ]) {
    const partial = progressBrief(runtime, checks, {
      move: "proceed",
      judgments: { [order[0]!]: order[0] === r },
    });
    expect(partial.instructions.map((i) => i.phase)).toEqual([
      "postcheck",
      order[0] === r ? "postcheck" : "apply",
    ]);
    const mixed = progressBrief(runtime, partial, {
      move: "proceed",
      judgments: { [order[1]!]: order[1] === r },
    });
    expect(mixed.instructions.map((i) => [i.text, i.phase])).toEqual([
      ["Research", "postcheck"],
      ["Revise", "apply"],
    ]);
    expect(mixed.observations[0]?.hostParams).toEqual({
      workerRole: "auditor",
    });
    const last = progressBrief(runtime, mixed, {
      move: "proceed",
      instructions: appliedInstructions(mixed),
      observations: {
        [mixed.observations[0]!.id]: { status: "resolved", value: true },
      },
    });
    expect(last.instructions.map((i) => i.phase)).toEqual(["postcheck"]);
    const done = progressBrief(runtime, last, {
      move: "proceed",
      judgments: { [last.judgments[0]!.id]: true },
    });
    expect(done.instructions.map((i) => i.text)).toEqual(["Publish"]);
  }
});
const resolved = (value: string) => ({ status: "resolved" as const, value });
it("act.batch restores just an unanswered ask alongside completed work", () => {
  const { first, runtime, restore } = setup(
    'let budget=Num();let deadline=Str();batch($instruct("Research"),$observe(budget,"Budget?"),$observeOrAsk(deadline,"Deadline?"));$instruct(`By ${deadline}`);',
  );
  const [a, b] = first.observations;
  const next = progressBrief(runtime, first, {
    move: "proceed",
    instructions: appliedInstructions(first),
    observations: {
      [a!.id]: { status: "unknown" },
      [b!.id]: { status: "needs-user" },
    },
  });
  const restored = restore(next);
  expect(restored.observations).toEqual([b]);
  expect(restored.instructions).toEqual([]);
  expect(
    progressBrief(runtime, next, {
      move: "proceed",
      observations: { [b!.id]: resolved("Friday") },
    }).instructions[0]?.text,
  ).toBe("By Friday");
});
it("act.batch keeps observation groups atomic and orders writes by acceptance", () => {
  const { first, runtime } = setup(
    'let a=Str();let b=Num();let c=Str();batch($observe(a,"First"),$observe(a,"Second"),$observeOrAsk({b,c}));$instruct("done");',
  );
  const [x, y, z] = first.observations.map((o) => o.id);
  const together = progressBrief(runtime, first, {
    move: "proceed",
    observations: {
      [y!]: resolved("Y"),
      [x!]: resolved("X"),
      [z!]: {
        fields: {
          b: { status: "resolved", value: 2 },
          c: { status: "needs-user" },
        },
      },
    },
  });
  expect(rootTraversal(together).cells.a).toBe("Y");
  expect(rootTraversal(together).cells.b).toBeUndefined();
  expect(together.observations).toHaveLength(1);
  const partial = progressBrief(runtime, first, {
    move: "proceed",
    observations: { [y!]: resolved("Y") },
  });
  const reversed = progressBrief(runtime, partial, {
    move: "proceed",
    observations: { [x!]: resolved("X") },
  });
  expect(rootTraversal(reversed).cells.a).toBe("X");
});
it("act.batch banks later writes before acknowledging inherited deflection", () => {
  const { first, runtime, restore } = setup(
    'let a=Str();this.deflectWhen="Leave?";this.catchDeflection=()=>true;batch($instruct("A"),$instruct("B"),$observe(a,"value"));',
  );
  expect(first.judgments).toHaveLength(2);
  const pending = progressBrief(runtime, first, {
    move: "proceed",
    instructions: appliedInstructions(first, [first.instructions[0]!.id]),
    judgments: Object.fromEntries(first.judgments.map((j) => [j.id, true])),
    observations: { [first.observations[0]!.id]: resolved("held") },
  });
  expect(restore(pending).deflection).toBeDefined();
  const after = progressBrief(runtime, pending, { move: "deflect" });
  expect(after.instructions.map((i) => i.text)).toEqual(["B"]);
  expect(after.observations).toEqual([]);
  expect(rootTraversal(after).cells.a).toBe("held");
});
it("act.batch pins each observation target independently across partial updates", () => {
  const { first, runtime, restore } = setup(
    'this.catchDeflection=()=>true;this.catchInterruption=()=>true;let items=Array(Str()); let index=Num();items.$set(["a","b"]);index.$set(0);batch($observe(index,"Index"),$observeOrAsk(items[index],"Item"));$instruct("done");',
  );
  const waiting = progressBrief(runtime, first, {
    move: "proceed",
    observations: {
      [first.observations[0]!.id]: { status: "resolved", value: 1 },
    },
  });
  expect(restore(waiting).observations[0]).toMatchObject({ cell: "items[0]" });
  const interrupted = progressBrief(runtime, waiting, {
    move: "interrupt",
    interruption: { id: "pause" },
  });
  expect(interrupted.observations).toEqual(waiting.observations);
  const caught = progressBrief(runtime, interrupted, { move: "deflect" });
  expect(caught.observations).toMatchObject([{ cell: "items[1]" }]);
});
it("act.batch resumes nested invocations and resets members per map row", () => {
  const { first, runtime, restore } = setup(
    'let xs=Array(Str());xs.$set(["a","b"]);xs.$map(()=>{invoke(()=>batch($instruct("A"),$instruct("B")));});$instruct("done");',
  );
  const second = progressBrief(runtime, first, {
    move: "proceed",
    instructions: appliedInstructions(first, [first.instructions[0]!.id]),
  });
  expect(restore(second).instructions.map((i) => i.text)).toEqual(["B"]);
  const next = progressBrief(runtime, second, {
    move: "proceed",
    instructions: appliedInstructions(second),
  });
  expect(next.instructions.map((i) => i.text)).toEqual(["A", "B"]);
  expect(next.instructions[0]!.id).not.toBe(first.instructions[0]!.id);
});
it.each([true, false])(
  "act.batch restarts imported checks at their original sites caught=%s",
  (caught) => {
    const work = parse(`"arc"; import Gate from "host:gate";
      function Work() {
        this.catchInterruption = () => true;
        this.catchDeflection = () => ${caught};
        batch(
          $instructLoop("A", { resolveWhen: () => Gate.ready(), deflectWhen: "Leave?" }),
          $instructLoop("B", { resolveWhen: () => Gate.ready() }),
        );
      }`);
    const main = parse(`"arc"; import { Work } from "worker";
      function Main() { this.trigger = () => true; $enter(Work); }`);
    const runtime = new TestRuntime()
      .add("batch-test", main)
      .add("worker", work)
      .init();
    const preferredMatch = arc("batch-test", "Main");
    const root = runtime.newTraversal(preferredMatch);
    root.phase = "entered";
    const first = startRun(runtime, [root], EMPTY_DIALOG);
    const interrupted = progressBrief(runtime, first, {
      move: "interrupt",
      interruption: { id: "resume" },
    });
    expect(interrupted.hostCalls).toEqual(first.hostCalls);
    const pending = progressBrief(runtime, interrupted, {
      move: "proceed",
      judgments: { [interrupted.judgments[0]!.id]: true },
    });
    const checkpoint: typeof pending.traversals = JSON.parse(
      JSON.stringify(pending.traversals),
    );
    const resumed = startRun(runtime, checkpoint, EMPTY_DIALOG);
    if (caught) {
      const next = progressBrief(runtime, resumed, { move: "deflect" });
      expect(next.hostCalls).toEqual(first.hostCalls);
      expect(next.instructions).toEqual(first.instructions);
    } else {
      const end = progressTerminal(runtime, resumed, { move: "deflect" });
      const trigger = startTrigger(runtime, EMPTY_DIALOG, end.traversals);
      const restart = runtime.progressTrigger(trigger, { preferredMatch });
      const next = startRun(runtime, restart.traversals, EMPTY_DIALOG);
      expect(next.hostCalls).toHaveLength(2);
      expect(next.hostCalls).toEqual(first.hostCalls);
    }
  },
);

it("act.batch preserves postchecks on interruption and poisons the whole frontier", () => {
  const { first, runtime, restore } = setup(
    'this.catchInterruption=()=>true;batch($instructLoop("A",{resolveWhen:"Done?"}),$instruct("B"));',
  );
  const pending = progressBrief(runtime, first, {
    move: "proceed",
    instructions: appliedInstructions(first, [first.instructions[0]!.id]),
  });
  const caught = progressBrief(runtime, pending, {
    move: "interrupt",
    interruption: { id: "change" },
  });
  expect(restore(caught).instructions.map((i) => i.phase)).toEqual([
    "postcheck",
    "apply",
  ]);
  expect(runtime.progress(caught, { move: "poison" })).toMatchObject({
    outcome: "poisoned",
  });
});

it("act.batch admits a completed root on the next trigger probe", () => {
  const { runtime, first, freshRuntime } = setup(
    'this.trigger=()=>true;batch($instruct("A"),$instruct("B"));',
  );
  const end = progressTerminal(runtime, first, {
    move: "proceed",
    instructions: appliedInstructions(first),
  });
  expect(end.outcome).toBe("covered");
  const next = startTrigger(
    freshRuntime(),
    EMPTY_DIALOG,
    JSON.parse(JSON.stringify(end.traversals)),
  );
  expect(next.issues).toEqual([]);
  expect(next.matched).toBe(arc("batch-test", "Main"));
});

it("act.batch rejects a mismatched checkpoint owner and member", () => {
  const { first, restore } = setup('batch($instruct("A"));');
  const root = rootTraversal(first);
  const seg = root.activeFrame!.activeSeg;
  if (seg.kind !== "batch") throw Error();
  const id = seg.owner;
  const member = Object.values(root.frame.actionStates).find(
    (state) => state?.kind === "instruction",
  )!;
  Object.assign(member, { kind: "observe" });
  expect(() => restore(first)).toThrow(/batch member/);
  member.kind = "instruction";
  delete root.frame.actionStates[id];
  expect(() => restore(first)).toThrow(/batch/);
});

it("act.batch applies valid group fields and keeps invalid siblings pending", () => {
  const { first, runtime } = setup(
    'let a=Str();let b=Bool();let c=Num();batch($observe({a,b}),$observe(c,"Count?"));',
  );
  const [group, single] = first.observations;
  const partial = progressBrief(runtime, first, {
    move: "proceed",
    observations: {
      [group!.id]: {
        fields: { a: resolved("kept"), b: { status: "unknown" } },
      },
      [single!.id]: resolved("invalid"),
    },
  });
  expect(rootTraversal(partial).cells.a).toBe("kept");
  expect(partial.observations).toEqual([single]);
  expect(partial.issues).toHaveLength(1);
});

it("act.batch restarts unfinished members and reevaluates targets after deflection", () => {
  const { first, runtime, restore } = setup(`
    this.catchDeflection = () => true;
    let items = Array(Str());
    let index = Num();
    items.$set(["a", "b"]);
    index.$set(0);
    batch(
      $instruct("Outline"),
      $instructLoop("A", { deflectWhen: "Leave?", resolveWhen: "A done?" }),
      $instructLoop("B", { deflectWhen: "Stop?", resolveWhen: "B done?" }),
      $observe(index, "Index"),
      $observeOrAsk(items[index], "Item")
    );`);
  const checks = progressBrief(runtime, first, {
    move: "proceed",
    instructions: appliedInstructions(first),
    observations: {
      [first.observations[0]!.id]: { status: "resolved", value: 1 },
    },
  });
  expect(checks.observations).toMatchObject([{ cell: "items[0]" }]);
  const [a, b] = checks.instructions;
  const pending = progressBrief(runtime, checks, {
    move: "proceed",
    judgments: {
      [a!.postcheck!.judgmentIds[0]!]: true,
      [b!.postcheck!.judgmentIds[0]!]: false,
    },
  });
  expect(pending.deflection).toBeDefined();
  const fresh = progressBrief(runtime, pending, { move: "deflect" });
  expect(fresh.instructions.map((i) => [i.text, i.phase])).toEqual([
    ["A", "apply"],
    ["B", "apply"],
  ]);
  expect(fresh.judgments).toEqual(first.judgments);
  expect(fresh.observations).toMatchObject([{ cell: "items[1]" }]);
  expect(restore(fresh).instructions).toEqual(fresh.instructions);
});
