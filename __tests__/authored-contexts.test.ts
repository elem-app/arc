import { describe, expect, it } from "vitest";
import type { ActionBrief, TerminalBrief } from "../src/types/index.js";
import {
  CONTEXTS,
  type Context,
  IMPORT,
  SOURCE,
  enter,
  programInContext,
  runtimeFor,
} from "./context-helpers.js";
import {
  EMPTY_DIALOG,
  TestRuntime as Runtime,
  actionProgress,
  appliedInstructions,
  arc,
  ownedChild,
  progressBrief,
  progressTerminal,
  rootTraversal,
  settleTransitions,
  startTrigger,
  traversalByRef,
} from "./helpers.js";

function enterActionContext(runtime: Runtime, context: Context) {
  const entered = enter(runtime);
  if (context === "catchDeflection" || context === "catchInterruption") {
    return runtime.progress(
      actionProgress(entered),
      context === "catchDeflection"
        ? { move: "deflect" }
        : { move: "interrupt", interruption: { id: "evaluate" } },
      EMPTY_DIALOG,
    );
  }
  return entered;
}

function completedSubject(
  runtime: Runtime,
  result: ActionBrief | TerminalBrief,
  context: Context,
) {
  let current = settleTransitions(runtime, result, EMPTY_DIALOG);
  if (current.canProgress) {
    expect(current.instructions).toHaveLength(1);
    expect(current.judgments).toEqual([]);
    current = progressTerminal(runtime, current, {
      move: "proceed",
      instructions: appliedInstructions(current),
    });
  }
  expect(current.issues).toEqual([]);
  expect(current.outcome).toBe(
    context === "catchDeflection" ? "deflected" : "covered",
  );
  if (context === "guard" || context === "owned child")
    return ownedChild(rootTraversal(current), "Main.Child");
  if (context === "imported arc")
    return traversalByRef(current, arc(IMPORT, "Work"));
  return rootTraversal(current);
}

describe("expressions at authored evaluation sites", () => {
  it.each(CONTEXTS)(
    "evaluates Enum order, arithmetic, short-circuiting and chained fmt in %s",
    (context) => {
      const source = programInContext(
        context,
        'let choice = Enum(["z", "a"]); let count = Num(); let receipt = Str(); let unset = Num();',
        `choice.$set("z"); count.$set(2);
       if (choice < "a" && Num.isFinite(count * 3)) {
         receipt.$set(fmt(fmt(true ? count * 3 - 1 : unset + 1)));
       }
       if (false && judge("unreachable")) { receipt.$set("wrong"); }
       if (true || judge("unreachable")) {} else { receipt.$set("wrong"); }`,
        'receipt == "5"',
      );
      const runtime = runtimeFor(source);
      let output: ActionBrief | TerminalBrief;
      if (context === "trigger") {
        const trigger = startTrigger(runtime, EMPTY_DIALOG);
        expect(trigger.judgments).toEqual([]);
        expect(trigger.matched).toBe(arc(SOURCE, "Main"));
        output = runtime.start(trigger.traversals, EMPTY_DIALOG);
      } else {
        output = enterActionContext(runtime, context);
      }
      const subject = completedSubject(runtime, output, context);
      expect(subject?.cells.receipt).toBe("5");
    },
  );
});

it.each(CONTEXTS)(
  "consumes a declared host result once at the authored %s site",
  (context) => {
    const source = programInContext(
      context,
      "let receipt = Num();",
      "receipt.$set(Api.number(7));",
      "receipt == 9",
    );
    const imported = (text: string) =>
      text.replace('"arc";', '"arc"; import Api from "host:api";');
    const runtime = runtimeFor({
      main: imported(source.main),
      ...(source.library && { library: imported(source.library) }),
    });
    let result: ActionBrief | TerminalBrief;
    if (context === "trigger") {
      const pending = startTrigger(runtime, EMPTY_DIALOG);
      expect(pending.hostCalls).toHaveLength(1);
      expect(pending.hostCalls[0]).toMatchObject({
        module: "api",
        operation: "number",
        arguments: [7],
      });
      const matched = runtime.progressTrigger(
        pending,
        {
          hostCalls: {
            [pending.hostCalls[0]!.id]: { status: "resolved", value: 9 },
          },
        },
        EMPTY_DIALOG,
      );
      expect(matched.matched).toBe(arc(SOURCE, "Main"));
      result = runtime.start(matched.traversals, EMPTY_DIALOG);
    } else {
      const pending = actionProgress(enterActionContext(runtime, context));
      expect(pending.hostCalls).toHaveLength(1);
      expect(pending.hostCalls[0]).toMatchObject({
        module: "api",
        operation: "number",
        arguments: [7],
      });
      result = runtime.progress(
        pending,
        {
          move: "proceed",
          instructions: appliedInstructions(pending),
          hostCalls: {
            [pending.hostCalls[0]!.id]: { status: "resolved", value: 9 },
          },
        },
        EMPTY_DIALOG,
      );
    }
    expect(completedSubject(runtime, result, context)?.cells.receipt).toBe(9);
  },
);

it.each([
  "action",
  "catchDeflection",
  "catchInterruption",
  "invoke",
  "map",
  "filterMap",
  "owned child",
  "imported arc",
] as const)(
  "act.observe-or-ask keeps the same pending question through unknown and needs-user in %s",
  (context) => {
    const runtime = runtimeFor(
      programInContext(
        context,
        "let receipt = Str();",
        '$observeOrAsk(receipt, "Which value?");',
        'receipt == "answer"',
      ),
    );
    let pending = actionProgress(enterActionContext(runtime, context));
    const id = pending.observations[0]!.id;
    for (const status of ["unknown", "needs-user"] as const) {
      pending = progressBrief(runtime, pending, {
        move: "proceed",
        observations: { [id]: { status } },
      });
      expect(pending.observations).toHaveLength(1);
      expect(pending.observations[0]).toMatchObject({
        id,
        question: "Which value?",
      });
    }
    const result = runtime.progress(
      pending,
      {
        move: "proceed",
        observations: { [id]: { status: "resolved", value: "answer" } },
      },
      EMPTY_DIALOG,
    );
    expect(completedSubject(runtime, result, context)?.cells.receipt).toBe(
      "answer",
    );
  },
);
