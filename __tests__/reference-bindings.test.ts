import { describe, expect, it } from "vitest";

import { hmd } from "../src/host-utils/index.js";
import { parse, validate } from "../src/parser/index.js";
import { Runtime, toArcRef, toNodeRef } from "../src/runtime/index.js";
import type {
  ActionBrief,
  ArcTraversalSet,
  EnterNodeAction,
} from "../src/types/index.js";
import {
  appliedInstructions,
  EMPTY_DIALOG,
  progressBrief,
  progressTerminal,
  renderSemanticTextForTest,
  rootTraversal,
  settleTransitions,
  startRun,
  withExperimentalRewalk,
} from "./helpers.js";

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const texts = (brief: ActionBrief) =>
  brief.instructions.map((item) => renderSemanticTextForTest(item.text));
const start = (runtime: Runtime, source = "main", root = "Main") => {
  const traversal = runtime.newTraversal(toArcRef(source, root));
  traversal.phase = "entered";
  return startRun(runtime, [traversal], EMPTY_DIALOG);
};
const advance = (runtime: Runtime, brief: ActionBrief) =>
  progressBrief(runtime, brief, {
    move: "proceed",
    instructions: appliedInstructions(brief),
  });

/** Exercise reconstruction at every blocking instruction as well as ordinary execution. */
function collect(
  create: () => Runtime,
  restore = false,
): { messages: string[]; traversals: ArcTraversalSet } {
  let runtime = create();
  let brief = settleTransitions(
    runtime,
    runtime.enterArc(toArcRef("main", "Main"), () => EMPTY_DIALOG),
  );
  const messages: string[] = [];
  for (let count = 0; brief.canProgress && count < 30; count++) {
    expect(brief.issues).toEqual([]);
    if (restore) {
      runtime = create();
      brief = startRun(runtime, json(brief.traversals), EMPTY_DIALOG);
    }
    expect(brief.issues).toEqual([]);
    messages.push(...texts(brief));
    brief = settleTransitions(
      runtime,
      runtime.progress(
        brief,
        brief.allowedMoves.includes("proceed")
          ? { move: "proceed", instructions: appliedInstructions(brief) }
          : { move: "deflect" },
      ),
    );
  }
  expect(brief.canProgress).toBe(false);
  expect(brief.issues).toEqual([]);
  expect(rootTraversal(brief).state).toBe("covered");
  return { messages, traversals: brief.traversals };
}

describe("initialization reference binding", () => {
  it.each(["before", "after"])(
    "compose.roots enters and reads sibling roots declared %s the caller",
    (order) => {
      const main =
        "function Main(){ $enter(Research); if (Research.state == State.COVERED) $instruct(`${Research.ref}`); }";
      const research = 'function Research(){ $instruct("research"); }';
      const document = parse(
        `"arc"; ${order === "before" ? research + main : main + research}`,
      );
      const result = collect(
        () => new Runtime().add("main", json(document)).init(),
        true,
      );
      expect(result.messages).toEqual(["research", "arc:main:Research"]);
    },
  );

  it.each(["canonical", "forgetful", "newcopy"])(
    "compose.roots preserves %s sibling lifecycle and copied state",
    (mode) => {
      const target = mode === "canonical" ? "Research" : `${mode}(Research)`;
      const document = parse(`"arc";
      function Main(){ $enter(${target}); $enter(${target}); $instruct(\`canonical covered: \${Research.state == State.COVERED}\`); }
      function Research(){ $instruct("research"); }`);
      const result = collect(
        () => new Runtime().add("main", document).init(),
        true,
      );
      expect(result.messages).toEqual([
        ...(mode === "canonical" ? ["research"] : ["research", "research"]),
        `canonical covered: ${mode !== "newcopy"}`,
      ]);
      const main = result.traversals.find(
        (t) => t.ref === toArcRef("main", "Main"),
      )!;
      expect(main.ephemeralChildren).toHaveLength(mode === "newcopy" ? 2 : 0);
      expect(
        result.traversals.some((t) => t.ref === toArcRef("main", "Research")),
      ).toBe(mode !== "newcopy");
    },
  );

  it.each(["Research", "forgetful(Research)", "newcopy(Research)"])(
    "compose.roots binds sibling loop target %s",
    (target) => {
      const document = parse(
        `"arc"; function Main(){ $enterLoop(${target}, {resolveWhen: () => true}); } function Research(){ $instruct("loop"); }`,
      );
      expect(
        collect(() => new Runtime().add("main", document).init(), true)
          .messages,
      ).toEqual(["loop"]);
    },
  );

  it.each(["Intro", "newcopy(Intro)"])(
    "compose.binding retains indirect imported declarations through %s with caller collisions",
    (target) => {
      for (const collision of [false, true]) {
        const main =
          parse(`"arc"; import {Intro} from "intro"; ${collision ? 'import {Wrong as Prelude} from "wrong";' : ""}
        function Main(){ $enter(${target}); $instruct("main done"); } function Research(){ $instruct("wrong research"); }`);
        const intro = parse(`"arc"; import {Prelude} from "prelude";
        function Intro(){ $enter(Prelude); if (Prelude.state == State.COVERED) $enter(Research); $enter(Child);
          function Child(){ $instruct(\`child \${Research.ref}\`); $enter(newcopy(Prelude)); $enter(newcopy(Local)); function Local(){ $instruct("local copy"); } }
        } function Research(){ $instruct("intro research"); }`);
        const create = () =>
          new Runtime()
            .add("main", json(main))
            .add("intro", json(intro))
            .add(
              "prelude",
              parse('"arc"; function Prelude(){ $instruct("right prelude"); }'),
            )
            .add(
              "wrong",
              parse('"arc"; function Wrong(){ $instruct("wrong prelude"); }'),
            )
            .init();
        const result = collect(create, true);
        expect(result.messages).toEqual([
          "right prelude",
          "intro research",
          "child arc:intro:Research",
          "right prelude",
          "local copy",
          "main done",
        ]);
        expect(
          result.traversals.some(
            (t) =>
              t.ref === toArcRef("main", "Research") ||
              t.ref === toArcRef("wrong", "Wrong"),
          ),
        ).toBe(false);
      }
    },
  );

  it("compose.binding selects separate nested occurrences under colliding copied owners", () => {
    const document = parse(`"arc"; function Main(){
      $enter(Worker); $enter(newcopy(Group)); $enter(newcopy(Group));
      function Worker(){ $instruct("outer"); }
      function Group(){
        $instruct(\`before \${Worker.state == State.COVERED}\`); $enter(Worker);
        $instruct(\`after \${Worker.state == State.COVERED}\`);
        function Worker(){ $instruct("inner"); }
      }
    }`);
    const result = collect(
      () => new Runtime().add("main", document).init(),
      true,
    );
    expect(result.messages).toEqual([
      "outer",
      "before false",
      "inner",
      "after true",
      "before false",
      "inner",
      "after true",
    ]);
    const copies = result.traversals[0]!.ephemeralChildren;
    expect(copies).toHaveLength(2);
    expect(copies.map((t) => t.ownedChildren[0]?.ref)).toEqual([
      toNodeRef("main", ["Main", "Group#body/1", "Worker"]),
      toNodeRef("main", ["Main", "Group#body/2", "Worker"]),
    ]);
  });

  it("compose.binding keeps named parent state canonical and resolves siblings outside inner copies", () => {
    const document = parse(`"arc"; function Main(){ $enter(newcopy(Parent));
      function Parent(){ $enter(Child); $enter(newcopy(Child));
        $instruct(\`parent \${Parent.state == State.COVERED}, child \${Child.state == State.COVERED}\`);
        function Child(){ $enter(Sibling); }
        function Sibling(){ $instruct("sibling"); }
      }
    }`);
    const result = collect(
      () => new Runtime().add("main", document).init(),
      true,
    );
    expect(result.messages).toEqual(["sibling", "parent false, child true"]);
    const parent = result.traversals[0]!.ephemeralChildren[0]!;
    expect(parent.ownedChildren.map((t) => t.ref)).toContain(
      toNodeRef("main", ["Main", "Parent#body/0", "Sibling"]),
    );
    expect(parent.ephemeralChildren[0]!.ownedChildren).toEqual([]);
  });

  it("compose.binding restores foreign-copy read sets and rewalks after the imported dependency changes", () => {
    const main = parse(
      '"arc"; import {Intro} from "intro"; function Main(){ $enter(newcopy(Intro)); }',
    );
    const intro = withExperimentalRewalk(
      parse(`"arc"; import {Prelude} from "prelude";
      function Intro(){
        if (Prelude.state == State.COVERED && Child.state != State.COVERED) $instruct("rewalked");
        $enter(Prelude); $enter(Child); function Child(){}
      }`),
      "Intro",
    );
    const create = () =>
      new Runtime()
        .add("main", json(main))
        .add("intro", json(intro))
        .add(
          "prelude",
          parse('"arc"; function Prelude(){ $instruct("dependency"); }'),
        )
        .init();
    const first = start(create());
    expect(texts(first)).toEqual(["dependency"]);
    const copy = rootTraversal(first).ephemeralChildren[0]!;
    const entry = Object.values(copy.frame.actionStates).find(
      (state) => state?.kind === "enter-node",
    );
    expect(entry).toBeDefined();
    if (!entry || entry.kind !== "enter-node")
      throw new Error("Expected entry state");
    expect(entry.preSnapshot).toMatchObject({
      capturingSeg: "body",
      unresolvedKeys: [],
    });
    expect(Object.keys(entry.preSnapshot!.nodeStates).sort()).toEqual(
      [
        toNodeRef("prelude", ["Prelude"]),
        toNodeRef("main", ["Main", "Intro#body/0", "Child"]),
      ].sort(),
    );
    const rebuilt = create();
    const restored = startRun(rebuilt, json(first.traversals), EMPTY_DIALOG);
    const next = advance(rebuilt, restored);
    expect(texts(next)).toEqual(["rewalked"]);
    expect(
      progressTerminal(rebuilt, next, {
        move: "proceed",
        instructions: appliedInstructions(next),
      }).issues,
    ).toEqual([]);
  });

  it.each(["Research", "forgetful(Research)", "newcopy(Research)"])(
    "compose.roots matches deflection from sibling target %s",
    (target) => {
      const document = parse(`"arc"; function Main(){ let caught = Bool();
      this.catchDeflection = () => { caught.$set(this.deflection.escaped(Research)); return true; };
      if (caught != true) $enter(${target}); $instruct(\`caught \${caught}\`);
    } function Research(){ this.guard = () => State.DEFLECTED; }`);
      expect(
        collect(() => new Runtime().add("main", document).init(), true)
          .messages,
      ).toEqual(["caught true"]);
    },
  );

  it("compose.binding keeps ancestor-authored metadata bound while a shadowing child consumes it", () => {
    const document = parse(`"arc"; function Main(){
      let answer = Str({observing: \`\${Research.ref}: \${Research.state}\`});
      $enter(Research); $enter(Child);
      function Child(){ $observe(answer); function Research(){} }
    } function Research(){}`);
    const brief = start(new Runtime().add("main", document).init());
    expect(JSON.stringify(brief.observations)).toContain(
      "arc:main:Research: covered",
    );
  });

  it("compose.roots validates sibling channels and keeps sibling cells private", () => {
    const main =
      'function Main(){ let input = Str(); let result = Str(); input.$set("value"); $enter(Research, {args: {value: input}, returns: {result}}); $instruct(`${result}`); }';
    const research =
      "function Research(args = {value: Str()}, returns = {result: Str()}){ this.effects = () => { returns.result.$set(args.value); }; }";
    const document = parse(`"arc"; ${main} ${research}`);
    expect(
      collect(() => new Runtime().add("main", document).init(), true).messages,
    ).toEqual(["value"]);
    expect(() =>
      parse(
        `"arc"; ${main.replace("args: {value: input}", "args: {wrong: input}")} ${research}`,
      ),
    ).toThrow();
    expect(() =>
      parse(
        `"arc"; ${main.replace("let input = Str()", "let input = Num()").replace('input.$set("value")', "input.$set(1)")} ${research}`,
      ),
    ).toThrow();
    expect(() =>
      parse(
        '"arc"; function Main(){ let secret = Str(); } function Research(){ $instruct(`${secret}`); }',
      ),
    ).toThrow(/Unknown cell/);
  });

  it("compose.roots validates public target precedence and rejects enclosing entry despite imports", () => {
    const document = parse(
      '"arc"; import {B} from "b"; function Main(){ $enter(B); $instruct(`${B.state}|${B.ref}`); } function LocalB(){}',
    );
    document.roots[1]!.identifier = "B";
    const target = (document.roots[0]!.statements[0] as EnterNodeAction).target;
    expect(validate(document).map((issue) => issue.code)).toContain(
      "TARGET_IMPORT_MISMATCH",
    );
    target.imported = false;
    expect(validate(json(document))).toEqual([]);
    const runtime = new Runtime()
      .add("main", json(document))
      .add("b", parse('"arc"; function B(){ $instruct("wrong"); }'))
      .init();
    expect(texts(start(runtime))).toEqual(["covered|arc:main:B"]);
    const self = parse(
      '"arc"; import {B} from "b"; function Main(){ $enter(B); }',
    );
    self.roots[0]!.identifier = "B";
    expect(validate(self).map((issue) => issue.code)).toContain("SELF_ENTRY");
    expect(() =>
      parse('"arc"; function Main(){ $enter(newcopy(Main)); }'),
    ).toThrow(/enclosing node/);
    expect(() =>
      parse(
        '"arc"; function Main(){ function Research(){} $instruct(`${Research.ref}`); } function Research(){}',
      ),
    ).toThrow(/Arc root/);
  });

  it("compose.binding reconstructs copy sites under labels branches invokes maps and loops", () => {
    const document = parse(`"arc"; function Main(){
      let items = Array(Str()); items.$set(["one"]);
      label: { if (true) $enter(newcopy(Worker)); }
      invoke(() => { $enter(newcopy(Worker)); });
      items.$map(() => { $enter(newcopy(Worker)); });
      $enterLoop(newcopy(Worker), {resolveWhen: () => true});
      function Worker(){ $instruct("copy"); }
    }`);
    const create = () => new Runtime().add("main", json(document)).init();
    const result = collect(create, true);
    expect(result.messages).toEqual(["copy", "copy", "copy", "copy"]);
    const runtime = create();
    const copies = result.traversals[0]!.ephemeralChildren;
    expect(new Set(copies.map((copy) => copy.ref)).size).toBe(4);
    for (const copy of copies)
      expect(runtime.nodeForRef(copy.ref)?.identifier).toBe("Worker");
  });

  it("proto.registration binds each registration independently and initializes without execution", () => {
    const document = parse(
      '"arc"; function Main(){ if (Main.state != State.COVERED) $enter(newcopy(Research)); } function Research(){ $instruct(`${Research.ref}`); }',
    );
    const runtime = new Runtime().add("a", document).add("b", document);
    expect(runtime.newTraversalSet()).toEqual([]);
    runtime.init();
    expect(runtime.init()).toBe(runtime);
    expect(runtime.newTraversalSet()).toEqual([]);
    expect(texts(start(runtime, "a"))).toEqual(["arc:a:Research"]);
    expect(texts(start(runtime, "b"))).toEqual(["arc:b:Research"]);
    expect(
      runtime.nodeForRef(toNodeRef("a", ["Main", "Research#body/0c/0"]))
        ?.identifier,
    ).toBe("Research");
    expect(
      runtime.nodeForRef(toNodeRef("a", ["Main", "Wrong#body/0c/0"])),
    ).toBeUndefined();
  });
});

it("retains sibling read sets when dependent host operation specs are checked during init", () => {
  const spec = hmd.define({
    get: (root = hmd.ArcRef()) => hmd.ReturnsOf(root),
  });
  const runtime = new Runtime({ hostModules: new Map([["p", spec]]) })
    .add(
      "main",
      parse(`"arc"; import P from "host:p"; import {Root} from "dep";
   function Main(){
     let data=Struct({text:Str()});
     data.$set(P.get(Root.ref));
     if (Sibling.state != State.COVERED) $instruct(\`Result \${data.text}\`);
     function Sibling(){}
   }`),
    )
    .add("dep", parse('"arc"; function Root(args={},returns={text:Str()}){}'))
    .init();
  const first = start(runtime);
  const next = progressBrief(runtime, first, {
    move: "proceed",
    hostCalls: {
      [first.hostCalls[0]!.id]: { status: "resolved", value: { text: "ok" } },
    },
  });
  expect(texts(next)).toEqual(["Result ok"]);
  expect(
    progressTerminal(runtime, next, {
      move: "proceed",
      instructions: appliedInstructions(next),
    }).outcome,
  ).toBe("covered");
});
