import { describe, expect, it } from "vitest";
import { hmd } from "../src/host-utils/index.js";
import { parse, validate } from "../src/parser/index.js";
import { Runtime, toArcRef } from "../src/runtime/index.js";
import type { Document } from "../src/types/index.js";
import {
  EMPTY_DIALOG,
  actionProgress,
  actionTerminal,
  appliedInstructions,
  progressBrief,
  startRun,
} from "./helpers.js";

function run(runtime: Runtime, source: string, root: string) {
  const traversal = runtime.newTraversal(toArcRef(source, root));
  traversal.phase = "entered";
  return startRun(runtime, [traversal], EMPTY_DIALOG);
}

describe("expr.arc-ref", () => {
  it("reads args.ref as a declared channel", () => {
    const document = parse(`"arc";
      function Main(args = { ref: Str() }) {
        $instruct(\`\${args.ref}\`);
      }`);
    expect(document.roots[0]?.statements[0]).toMatchObject({
      kind: "instruction",
      template: {
        kind: "template-string",
        parts: [
          {
            kind: "expression",
            expression: { kind: "channel", namespace: "args", key: "ref" },
          },
        ],
      },
    });
    const runtime = new Runtime().add("main", document).init();
    const brief = actionProgress(
      runtime.enterArc(toArcRef("main", "Main"), () => EMPTY_DIALOG, {
        args: { ref: "argument value" },
      }),
    );
    expect(brief.issues).toEqual([]);
    expect(brief.instructions[0]?.text).toBe("argument value");
  });

  it("reads returns.ref as a declared channel", () => {
    const document = parse(`"arc";
      function Main(args = {}, returns = { ref: Str() }) {
        let observed = Str();
        this.effects = () => {
          returns.ref.$set("return value");
          observed.$set(returns.ref);
        };
      }`);
    expect(document.roots[0]?.effects?.[1]).toMatchObject({
      kind: "set",
      value: { kind: "channel", namespace: "returns", key: "ref" },
    });
    const runtime = new Runtime().add("main", document).init();
    const brief = actionTerminal(
      runtime.enterArc(toArcRef("main", "Main"), () => EMPTY_DIALOG),
    );
    expect(brief.issues).toEqual([]);
    expect(brief.traversals[0]?.cells.observed).toBe("return value");
  });

  it.each([
    ["field receiver", "let value = Str(); value.$set(rows[Main.ref].label);"],
    [
      "array length receiver",
      "let value = Num(); value.$set(rows[Main.ref].items.length);",
    ],
    [
      "array element receiver",
      "let value = Num(); value.$set(rows[Main.ref].items[0]);",
    ],
    [
      "satisfies receiver",
      "let value = Bool(); value.$set(rows[Main.ref].label.satisfies(Str()));",
    ],
    ["map receiver", "rows[Main.ref].items.$map(() => {});"],
  ])("preserves index diagnostics for bound Arc refs in %s", (_site, body) => {
    const runtime = new Runtime()
      .add(
        "main",
        parse(`"arc";
      function Main() {
        let rows = Array(Struct({ label: Str(), items: Array(Num()) }));
        rows.$set([{ label: "row", items: [1] }]);
        ${body}
      }`),
      )
      .init();
    const brief = actionTerminal(
      runtime.enterArc(toArcRef("main", "Main"), () => EMPTY_DIALOG),
    );
    expect(brief.issues).toContainEqual(
      expect.objectContaining({
        reasonCode: "invalid-array-index",
        reason: expect.stringContaining("arc:main:Main"),
      }),
    );
  });

  it.each([
    ["guidance", 'this.guidance = `${B.ref}`; $instruct("work");'],
    [
      "observation declaration",
      "let answer = Str({ observing: `${B.ref}` }); $observe(answer);",
    ],
    [
      "nested observation declaration",
      "let answer = Struct({ label: Str({ observing: `${B.ref}` }) }); $observe(answer);",
    ],
    [
      "artifact initializer",
      "let file = Artifact(B.ref); $instruct(`${file}`);",
    ],
    [
      "guard",
      'this.guard = () => { if (judge(`${B.ref}`)) return State.SKIPPED; }; $instruct("work");',
    ],
    [
      "deflection",
      'this.deflectWhen = () => judge(`${B.ref}`); $instruct("work");',
    ],
    [
      "instruction resolution",
      '$instructLoop("work", { resolveWhen: () => judge(`${B.ref}`) });',
    ],
    [
      "entry resolution",
      "$enterLoop(Child, { resolveWhen: () => judge(`${B.ref}`) }); function Child() {}",
    ],
    [
      "callback",
      'let items = Array(Str()); items.$set(["one"]); items.$map(() => { $instruct(`${B.ref}`); });',
    ],
    ["nested host arguments", "Host.$send({ target: [B.ref] });"],
  ])("renders bound Arc refs in %s", (_site, body) => {
    const declaration = hmd.define({
      send: (input = hmd.Struct({ target: hmd.Array(hmd.Str()) })) => {
        void input;
      },
    });
    const runtime = new Runtime({
      hostModules: new Map([["test", declaration]]),
    })
      .add(
        "main",
        parse(
          `"arc"; import { B } from "b"; import Host from "host:test"; function Main() { $enter(Work); function Work() { ${body} } }`,
        ),
      )
      .add("b", parse('"arc"; function B() {}'))
      .init();
    const brief = run(runtime, "main", "Main");
    expect(
      JSON.stringify({
        instructions: brief.instructions,
        observations: brief.observations,
        judgments: brief.judgments,
        hostCalls: brief.hostCalls,
      }),
    ).toContain("arc:b:B");
  });

  it("reads Arc refs in triggers and preserves Struct fields named ref", () => {
    const runtime = new Runtime()
      .add(
        "main",
        parse(`"arc";
      function Main() {
        this.trigger = () => judge(\`Start \${Main.ref}\`);
        let data = Struct({ ref: Str() });
        data.$set({ ref: "field value" });
        $instruct(\`\${data.ref}\`);
      }`),
      )
      .init();
    expect(
      JSON.stringify(runtime.startTrigger([], () => EMPTY_DIALOG)),
    ).toContain("arc:main:Main");
    expect(run(runtime, "main", "Main").instructions[0]?.text).toBe(
      "field value",
    );
  });

  it("binds identical import spellings independently in each registered document", () => {
    const runtime = new Runtime();
    for (const source of ["b", "another-b"]) {
      runtime.add(source, parse('"arc"; function B() {}'));
      runtime.add(
        `caller-${source}`,
        parse(`"arc"; import { B } from "${source}";
        function Main() { let ref = Str(); ref.$set(B.ref); $instruct(\`Target \${ref}\`); }`),
      );
    }
    runtime.init();
    for (const source of ["b", "another-b"])
      expect(
        run(runtime, `caller-${source}`, "Main").instructions[0]?.text,
      ).toBe(`Target arc:${source}:B`);
  });

  it("binds local roots and aliases to registration identity without modifying public IR", () => {
    const document = parse(`"arc"; import { B as Other } from "b";
      function Main() { $instruct(\`\${Main.ref}|\${Research.ref}|\${Other.ref}\`); }
      function Research() {}`);
    const before = JSON.stringify(document);
    const runtime = new Runtime()
      .add("b", parse('"arc"; function B() {}'))
      .add("first", document)
      .add("second", JSON.parse(before) as Document)
      .init();
    for (const source of ["first", "second"])
      expect(run(runtime, source, "Main").instructions[0]?.text).toBe(
        `arc:${source}:Main|arc:${source}:Research|arc:b:B`,
      );
    expect(JSON.stringify(document)).toBe(before);
  });

  it("rebuilds bindings on reconstruction and preserves declaration refs in imported copies", () => {
    const intro = parse(`"arc"; import { Verify } from "verification";
      function Intro() {
        $instruct(\`\${Intro.ref}|\${Research.ref}|\${Verify.ref}\`);
        $enter(newcopy(Child));
        function Child() { $instruct(\`nested \${Research.ref}\`); }
      }
      function Research() {}`);
    const create = () =>
      new Runtime()
        .add(
          "main",
          parse(
            '"arc"; import { Intro } from "intro"; function Main() { $enter(newcopy(Intro)); }',
          ),
        )
        .add("intro", JSON.parse(JSON.stringify(intro)) as Document)
        .add("verification", parse('"arc"; function Verify() {}'))
        .init();
    const original = create();
    const first = run(original, "main", "Main");
    expect(first.instructions[0]?.text).toBe(
      "arc:intro:Intro|arc:intro:Research|arc:verification:Verify",
    );
    const reconstructed = create();
    const restored = startRun(
      reconstructed,
      JSON.parse(JSON.stringify(first.traversals)),
      EMPTY_DIALOG,
    );
    expect(restored.instructions[0]?.text).toBe(first.instructions[0]?.text);
    const next = progressBrief(reconstructed, restored, {
      move: "proceed",
      instructions: appliedInstructions(restored),
    });
    expect(next.instructions[0]?.text).toBe("nested arc:intro:Research");
  });

  it("retries failed initialization without partial bindings and binds unexecuted branches", () => {
    const runtime = new Runtime().add(
      "main",
      parse(`"arc"; import { B } from "b";
      function Main() { if (false) { $instruct(\`unused \${B.ref}\`); } $instruct(\`\${B.ref}\`); }`),
    );
    expect(() => runtime.init()).toThrow(/unregistered arc/);
    runtime.add("b", parse('"arc"; function B() {}')).init();
    expect(run(runtime, "main", "Main").instructions[0]?.text).toBe("arc:b:B");
  });

  it("separates shared public expression occurrences before binding their scopes", () => {
    const a = parse('"arc"; function Main() { $instruct(`${Main.ref}`); }');
    const b = JSON.parse(JSON.stringify(a)) as Document;
    b.roots[0]!.statements = a.roots[0]!.statements;
    const runtime = new Runtime().add("a", a).add("b", b).init();
    expect(run(runtime, "a", "Main").instructions[0]?.text).toBe("arc:a:Main");
    expect(run(runtime, "b", "Main").instructions[0]?.text).toBe("arc:b:Main");
  });

  it.each([
    "function Main() { $instruct(`${Child.ref}`); function Child() {} }",
    "function Main() { function Child() { $instruct(`${Child.ref}`); } }",
    "function Main() { function B() {} $instruct(`${B.ref}`); }",
    "function Main() { function Other() { $instruct(`${B.ref}`); } function B() {} }",
  ])("rejects nested Arc reference receivers: %s", (body) => {
    expect(() => parse(`"arc"; import { B } from "b"; ${body}`)).toThrow(
      /Arc root/,
    );
  });

  it("validates public Arc reference leaves and gives local roots precedence over imports", () => {
    const document = parse(
      '"arc"; import { B } from "b"; function Main() { $instruct(`${B.ref}`); } function LocalB() {}',
    );
    document.roots[1]!.identifier = "B";
    const runtime = new Runtime()
      .add("local", document)
      .add("b", parse('"arc"; function B() {}'))
      .init();
    expect(run(runtime, "local", "Main").instructions[0]?.text).toBe(
      "arc:local:B",
    );
    const instruction = document.roots[0]!.statements[0]!;
    if (
      instruction.kind !== "instruction" ||
      instruction.template.kind !== "template-string"
    )
      throw new Error("Expected template");
    instruction.template.parts = [
      {
        kind: "expression",
        expression: { kind: "arcRef", identifier: "Missing" },
      },
    ];
    expect(validate(document)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "UNDEFINED_ARC" }),
      ]),
    );
    expect(() => new Runtime().add("bad", document)).toThrow(/Unknown Arc/);
  });
});
