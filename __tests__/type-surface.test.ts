import { expect, expectTypeOf, it } from "vitest";

import { parse } from "../src/parser/index.js";
import { Runtime, type TerminalBrief } from "../src/runtime/index.js";
import type {
  ActionInterruption,
  ActionMove,
  CatchInterruptionStatement,
  CellValue,
  Dialog,
  InterruptionContext,
  NodeState,
  TraversalControl,
} from "../src/types/index.js";
import { isUnionMemberSpec } from "../src/types/spec.js";

it("rejects a parsed Union declaration as a Union member", () => {
  const cell = parse(
    '"arc"; function Main() { let answer = Union([Num(), Str()]); }',
  ).roots[0]!.cells[0]!;
  expect(cell.type).toBe("union");
  expect(isUnionMemberSpec(cell)).toBe(false);
});

it("interruption.types exports hook state move and retained-root output contracts", () => {
  const document = parse(
    '"arc"; function Main() { this.catchInterruption = () => false; $instruct(`work`); }',
  );
  const hook: CatchInterruptionStatement[] | undefined =
    document.roots[0]!.catchInterruption;
  const state: NodeState = "interrupted";
  const move: ActionMove = "interrupt";
  const runtime = new Runtime().add("interrupt", document).init();
  const dialog: Dialog = { cursor: { user: 0, self: 0 }, lastTurns: [] };
  const brief = runtime.enterArc("arc:interrupt:Main", dialog);
  if (!brief.canProgress) throw new Error("Expected work");
  const interruption: ActionInterruption = { id: "network" };
  const output = runtime.progress(brief, { move, interruption }, dialog);
  if (output.canProgress || output.outcome !== "interrupted")
    throw new Error("Expected interruption");
  expectTypeOf<
    Extract<TraversalControl, { reason: "interrupted" }>["phase"]
  >().toEqualTypeOf<"catch" | "complete">();
  expectTypeOf<
    Extract<TraversalControl, { reason: "interrupted" }>["interruption"]
  >().toEqualTypeOf<InterruptionContext>();
  expectTypeOf<InterruptionContext["reason"]>().toEqualTypeOf<string>();
  expectTypeOf<ActionInterruption["reason"]>().toEqualTypeOf<
    string | undefined
  >();
  const retained: TerminalBrief = output;
  expectTypeOf(output).toMatchTypeOf<TerminalBrief>();
  expectTypeOf(output.returns).toEqualTypeOf<undefined>();
  expectTypeOf<
    Extract<TerminalBrief, { outcome: "covered" }>["returns"]
  >().toEqualTypeOf<Record<string, CellValue> | undefined>();
  expectTypeOf<
    Exclude<TerminalBrief, { outcome: "covered" }>["returns"]
  >().toEqualTypeOf<undefined>();
  expect(retained.traversals[0]?.state).toBe(state);
  expect(hook).toHaveLength(1);
});
