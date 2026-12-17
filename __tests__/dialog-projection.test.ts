import { describe, expect, expectTypeOf, it } from "vitest";
import { parse } from "../src/parser/index.js";
import {
  Runtime,
  RuntimeRegistrationError,
  type ProjectDialog,
} from "../src/runtime/index.js";
import type { ArcTraversalSet } from "../src/types/index.js";
import {
  actionProgress,
  actionTerminal,
  appliedInstructions,
  arc,
  EMPTY_DIALOG,
  groupObservation,
  payloadObject,
  rootTraversal,
  singleObservation,
} from "./helpers.js";

const main = arc("projection", "Main");
function runtimeFor(source: string) {
  return new Runtime().add("projection", parse(`"arc"; ${source}`)).init();
}
const project: ProjectDialog = (params) => {
  const role = Array.isArray(params)
    ? params[0]
    : typeof params === "string"
      ? params
      : payloadObject(params).workerRole;
  if (typeof role !== "string") throw new Error("Missing role");
  return {
    view: role,
    cursor: { user: 1, self: 1 },
    lastTurns: [{ role: "user", message: role }],
  };
};

describe("dialog projection", () => {
  it("dialog.replan binds a projector to each independent trigger and action chain", () => {
    const runtime = runtimeFor(`function Main(){
      this.trigger=()=>judge("Ready?") && Dialog.lastUserMessage=="yes";
      $instruct("Begin");
      $instruct(\`Finish \${Dialog.lastUserMessage}\`);
    }`);
    expectTypeOf<
      Parameters<Runtime["progress"]>["length"]
    >().toEqualTypeOf<2>();
    expectTypeOf<
      Parameters<Runtime["progressTrigger"]>["length"]
    >().toEqualTypeOf<2>();
    let answer = "no";
    const first = runtime.startTrigger([], () => project(answer));
    const retry = runtime.progressTrigger(first, {
      judgments: { unknown: true },
    });
    expect(retry.issues[0]?.kind).toBe("invalid-report");
    const other = runtime.startTrigger([], () => project("no"));
    const accept = (brief: typeof first) =>
      runtime.progressTrigger(brief, {
        judgments: { [brief.judgments[0]!.id]: true },
      });
    answer = "yes";
    const matched = accept(retry);
    expect(matched.matched).toBe(main);
    expect(accept(other).matched).toBeUndefined();
    expect(accept(first).matched).toBe(main);

    let message = "before";
    const pending = actionProgress(
      runtime.start(matched.traversals, () => project(message)),
    );
    const resumed = actionProgress(
      runtime.start(
        JSON.parse(JSON.stringify(pending.traversals)) as ArcTraversalSet,
        () => project("resumed"),
      ),
    );
    const direct = actionProgress(
      runtime.enterArc(main, () => project("direct")),
    );
    const finish = (brief: typeof pending) =>
      actionProgress(
        runtime.progress(brief, {
          move: "proceed",
          instructions: appliedInstructions(brief),
        }),
      ).instructions[0]?.text;
    message = "after";
    expect(finish(pending)).toBe("Finish after");
    expect(finish(direct)).toBe("Finish direct");
    expect(finish(resumed)).toBe("Finish resumed");
    expect(finish(pending)).toBe("Finish after");
  });

  it("dialog.scope restores observation, instruction and node scopes across reconstruction and retry", () => {
    const source = `function Main() {
      this.hostParams = { workerRole: "writer", workspace: "draft" };
      this.guidance = \`Guide \${Dialog.lastUserMessage}\`;
      let mark = Dialog.Cursor();
      let approved = Bool();
      mark.$set(Dialog.cursor);
      $instructLoop(\`Review \${Dialog.lastUserMessage}\`, {
        hostParams: {workerRole:"reviewer", tool:"review"},
        resolveWhen: () => {
          $observe(approved, \`Audit \${Dialog.lastUserMessage}\`, {hostParams:{workerRole:"auditor"}});
          return approved && judge(\`Done \${Dialog.lastUserMessage}?\`);
        }
      });
      if (Dialog.cursor.selfTurnsSince(mark) == 0) {
        $instruct(\`Publish \${fmt(Dialog.lastTurns(1))}\`);
      }
    }`;
    const initial = actionProgress(runtimeFor(source).enterArc(main, project));
    const reviewer = {
      workerRole: "reviewer",
      workspace: "draft",
      tool: "review",
    };
    const audit = singleObservation(initial.observations[0]);
    expect(audit).toMatchObject({
      hostParams: { ...reviewer, workerRole: "auditor" },
      question: "Audit auditor",
      guidance: "Guide auditor",
    });
    expect(initial.instructions[0]).toMatchObject({
      hostParams: reviewer,
      text: "Review reviewer",
      guidance: "Guide reviewer",
      postcheck: { observationIds: [audit.id] },
    });
    const runtime = runtimeFor(source);
    const resume = actionProgress(
      runtime.start(
        JSON.parse(JSON.stringify(initial.traversals)) as ArcTraversalSet,
        project,
      ),
    );
    expect(resume.observations).toEqual(initial.observations);
    const retry = actionProgress(runtime.progress(resume, { move: "deflect" }));
    expect(retry.issues).not.toHaveLength(0);
    expect(retry.observations).toEqual(initial.observations);
    expect(retry.instructions).toEqual(initial.instructions);
    const check = actionProgress(
      runtime.progress(retry, {
        move: "proceed",
        instructions: appliedInstructions(retry),
        observations: { [audit.id]: { status: "resolved", value: true } },
      }),
    );
    expect(rootTraversal(check).cells.approved).toBe(true);
    expect(check.judgments[0]).toMatchObject({
      hostParams: reviewer,
      question: "Done reviewer?",
      guidance: "Guide reviewer",
    });
    const done = actionProgress(
      runtime.progress(check, {
        move: "proceed",
        judgments: { [check.judgments[0]!.id]: true },
      }),
    );
    expect(done.instructions[0]).toMatchObject({
      text: 'Publish {"role":"user","message":"writer"}',
      guidance: "Guide writer",
      hostParams: { workerRole: "writer", workspace: "draft" },
    });
  });

  it("dialog.scope inherits the instruction projection in an unoverridden deflection observation", () => {
    const runtime = runtimeFor(`function Main(){
      this.hostParams = {workerRole:"writer"};
      let stop = Bool();
      $instruct("Check", {hostParams:"reviewer",deflectWhen:()=>{
        $observe(stop,\`Stop \${Dialog.lastUserMessage}?\`);
        return stop;
      }});
    }`);
    const pending = actionProgress(runtime.enterArc(main, project));
    expect(pending.observations[0]).toMatchObject({
      hostParams: "reviewer",
      question: "Stop reviewer?",
    });
  });

  it.each(["observe", "observeOrAsk"] as const)(
    "dialog.observation projects %s questions, fallback text and atomic groups",
    (mode) => {
      const runtime = runtimeFor(`function Main(){
      this.hostParams = {workerRole:"writer", workspace:"draft"};
      this.guidance = \`For \${Dialog.lastUserMessage}\`;
      let a = Bool({observing:\`A \${Dialog.lastUserMessage}?\`});
      let b = Bool({observing:\`B \${Dialog.lastUserMessage}?\`});
      $${mode}(a, \`Explicit \${Dialog.lastUserMessage}?\`, {hostParams:"one"});
      $${mode}(b, {hostParams:{workerRole:"two"}});
      $${mode}({a,b}, {hostParams:["group"]});
      $instruct(\`Back \${Dialog.lastUserMessage}\`);
    }`);
      const first = actionProgress(runtime.enterArc(main, project));
      expect(first.observations[0]).toMatchObject({
        hostParams: "one",
        question: "Explicit one?",
        guidance: "For one",
      });
      const answer = (brief: typeof first) =>
        actionProgress(
          runtime.progress(brief, {
            move: "proceed",
            observations: {
              [brief.observations[0]!.id]: {
                status: "resolved",
                value: false,
              },
            },
          }),
        );
      const second = answer(first);
      expect(second.observations[0]).toMatchObject({
        hostParams: { workerRole: "two", workspace: "draft" },
        question: "B two?",
        guidance: "For two",
      });
      const third = answer(second);
      const group = groupObservation(third.observations[0]);
      expect(group).toMatchObject({
        hostParams: ["group"],
        guidance: "For group",
        fields: [{ question: "A group?" }, { question: "B group?" }],
      });
      const retry = actionProgress(
        runtime.progress(third, {
          move: "proceed",
          observations: {
            [group.id]: {
              fields: {
                a: { status: "resolved", value: true },
                b:
                  mode === "observeOrAsk"
                    ? { status: "needs-user" }
                    : { status: "resolved", value: "bad" },
              },
            },
          },
        }),
      );
      expect(rootTraversal(retry).cells).toMatchObject({ a: false, b: false });
      expect(retry.observations).toEqual([group]);
      const done = actionProgress(
        runtime.progress(retry, {
          move: "proceed",
          observations: {
            [group.id]: {
              fields: {
                a: { status: "resolved", value: true },
                b: { status: "resolved", value: true },
              },
            },
          },
        }),
      );
      expect(rootTraversal(done).cells).toMatchObject({ a: true, b: true });
      expect(done.instructions[0]?.text).toBe("Back writer");
    },
  );

  it.each(["observe", "observeOrAsk"] as const)(
    "dialog.observation validates %s options and public Document payloads",
    (mode) => {
      const source = (args: string) =>
        `"arc"; function Main(){let a=Bool({observing:"A?"});let b=Bool({observing:"B?"}); $${mode}(${args});}`;
      for (const args of [
        "a, {other:1}",
        "a, {hostParams:false,hostParams:2}",
        "a, {...other}",
        'a, {["hostParams"]:1}',
        'a, "A?", {hostParams:null}',
        'a, "A?", 1',
        "a, {}, {}",
        'a, "A?", {}, {}',
        '{a,b}, "Q?"',
        "{a,b}, {}, {}",
      ]) {
        expect(() => parse(source(args)), args).toThrow();
      }
      for (const target of ["a", "{a,b}"]) {
        const doc = parse(
          source(`${target}, {hostParams:{workerRole:"auditor"}}`),
        );
        const action = doc.roots[0]!.statements[0]!;
        expect(action).toMatchObject({ hostParams: { workerRole: "auditor" } });
        Reflect.set(action, "hostParams", { bad: null });
        expect(() => new Runtime().add("bad", doc)).toThrow(
          RuntimeRegistrationError,
        );
      }
    },
  );

  it("dialog.trigger projects each candidate and restores its scope after an observation", () => {
    const runtime = runtimeFor(`function Main(){
      this.hostParams="writer";
      let ok=Bool();
      this.trigger=()=>{
        $observe(ok,\`Ready \${Dialog.lastUserMessage}?\`,{hostParams:"auditor"});
        return ok && Dialog.lastUserMessage == "writer";
      };
    }
    function Other(){
      this.hostParams="other";
      this.trigger=()=>Dialog.lastUserMessage == "other";
    }`);
    const initial = runtime.startTrigger([], project);
    expect(initial.matchableArcs).toEqual([arc("projection", "Other")]);
    expect(initial.observations[0]).toMatchObject({
      hostParams: "auditor",
      question: "Ready auditor?",
    });
    const done = runtime.progressTrigger(initial, {
      observations: {
        [initial.observations[0]!.id]: { status: "resolved", value: true },
      },
    });
    expect(done.matchableArcs).toContain(main);
    const shared = project("shared");
    const fixed = runtime.startTrigger([], () => shared);
    expect(fixed.matchableArcs).toEqual([]);
    expect(singleObservation(fixed.observations[0]).question).toBe(
      "Ready shared?",
    );
  });

  it("dialog.failure contains a throwing projector to the failing candidate or active root", () => {
    const runtime = runtimeFor(`function Main(){
      this.hostParams="writer";
      this.trigger=()=>Dialog.lastUserMessage == "writer";
      $instruct(\`For \${Dialog.lastUserMessage}\`);
    }
    function Other(){
      this.hostParams="other";
      this.trigger=()=>Dialog.lastUserMessage == "other";
    }`);
    const fail: ProjectDialog = (params) => {
      if (params === "writer") throw new Error("writer unavailable");
      return project(params);
    };
    const probe = runtime.startTrigger([], fail);
    expect(probe.issues).toMatchObject([
      { kind: "poisoned-traversal", reason: "writer unavailable" },
    ]);
    expect(probe.matched).toBe(arc("projection", "Other"));
    const failed = actionTerminal(runtime.enterArc(main, fail));
    expect(rootTraversal(failed).phase).toBe("poisoned");
    expect(failed.issues).toMatchObject([{ reason: "writer unavailable" }]);
  });

  it("dialog.failure retains pinned work on rejection and contains failures on new reads", () => {
    const runtime = runtimeFor(`function Main(){
      this.guidance=\`For \${Dialog.lastUserMessage}\`;
      $instruct("Check");
      if (Dialog.lastUserMessage == "writer") $instruct("Publish");
    }`);
    let available = true;
    const pending = actionProgress(
      runtime.enterArc(main, () => {
        if (available) return project("writer");
        throw new Error("cannot project");
      }),
    );
    available = false;
    const retry = actionProgress(
      runtime.progress(pending, { move: "deflect" }),
    );
    expect(retry.issues).not.toHaveLength(0);
    expect(retry.instructions).toEqual(pending.instructions);
    const result = runtime.progress(retry, {
      move: "proceed",
      instructions: appliedInstructions(retry),
    });
    expect(actionTerminal(result).issues).toMatchObject([
      { reason: "cannot project" },
    ]);
  });

  it("dialog.scope compares cursors by projected view across metadata changes", () => {
    const runtime = runtimeFor(`function Main(){
      this.hostParams={workerRole:"writer"};
      let mark=Dialog.Cursor();
      mark.$set(Dialog.cursor);
      $instructLoop("Check",{hostParams:{tool:"check"},resolveWhen:()=>Dialog.cursor.selfTurnsSince(mark)==0});
    }`);
    const same = actionProgress(runtime.enterArc(main, project));
    expect(same.instructions[0]?.hostParams).toEqual({
      workerRole: "writer",
      tool: "check",
    });
    const distinct = actionTerminal(
      runtime.enterArc(main, (params) =>
        project(payloadObject(params).tool ? "reviewer" : "writer"),
      ),
    );
    expect(distinct.issues[0]?.reasonCode).toBe("cross-view-comparison");
  });

  it("dialog.refresh acknowledges each genuine empty child visit before reading newer history", () => {
    for (const [target, visits] of [
      ["Child", 1],
      ["newcopy(Child)", 2],
    ] as const) {
      const runtime = runtimeFor(`function Main(){
        this.hostParams="writer";
        $enter(${target});
        $enter(${target});
        if(Dialog.lastUserMessage=="new") $instruct("updated");
        function Child(){}
      }`);
      let dialog = EMPTY_DIALOG;
      let next = actionProgress(runtime.enterArc(main, () => dialog));
      for (let i = 0; i < visits; i++) {
        expect(next.transition?.entered).toHaveLength(1);
        expect(next.transition?.exited).toEqual(next.transition?.entered);
        expect(next.transition?.hostParams).toBe("writer");
        dialog = project("new");
        next = actionProgress(runtime.progress(next, { move: "proceed" }));
      }
      expect(next.instructions[0]?.text).toBe("updated");
    }
  });

  it("dialog.failure identifies the evaluating node after a child exit", () => {
    const runtime = runtimeFor(`function Main(){
      this.hostParams="writer";
      $enter(Child);
      $instruct(\`Publish \${Dialog.lastUserMessage}\`);
      function Child(){}
    }`);
    const exit = actionProgress(
      runtime.enterArc(main, () => {
        throw new Error("writer unavailable");
      }),
    );
    expect(exit.transition?.hostParams).toBe("writer");
    const failed = actionTerminal(runtime.progress(exit, { move: "proceed" }));
    expect(failed.issues).toMatchObject([
      { active: exit.transition!.position, reason: "writer unavailable" },
    ]);
  });
});
