import { expect, it } from "vitest";
import { hmd, hostCallReturnSpec } from "../src/host-utils/index.js";
import { analyzeDocument, parse } from "../src/parser/index.js";
import {
  Runtime,
  RuntimeRegistrationError,
  toArcRef,
} from "../src/runtime/index.js";
import {
  instantiateHostOperationReturnSpec,
  instantiateHostOperationSpec,
} from "../src/spec/host-operations.js";
import { resolveProducer } from "../src/spec/resolution.js";
import {
  validateHostModuleSpec,
  type ArcTraversalSet,
  type HostCallBrief,
  type NodeSignature,
} from "../src/types/index.js";
import { actionProgress, EMPTY_DIALOG, settleTransitions } from "./helpers.js";

const parallel = hmd.define({
  fork: (target = hmd.ArcRef(), requests = hmd.Array(hmd.ArgsOf(target))) =>
    hmd.Array(hmd.ReturnsOf(target)),
  run: (target = hmd.ArcRef(), request = hmd.ArgsOf(target)) =>
    hmd.ReturnsOf(target),
  output: (target = hmd.ArcRef()) => hmd.ReturnsOf(target),
  check: (target = hmd.ArcRef(), request = hmd.ArgsOf(target)) => hmd.Bool(),
  ref: (target = hmd.ArcRef()) => hmd.Str(),
});
const source = "companies";
const main = toArcRef(source, "Compare");
const target = `function ResearchCompany(args={company:Str(), market:Str()},returns={summary:Str(), confidence:Num()}){}`;
const caller = `"arc"; import Parallel from "host:parallel";`;
const rows = [
  { company: "Apple", market: "US" },
  { company: "Toyota", market: "Japan" },
];
const reports = [
  { summary: "Apple US", confidence: 0.8 },
  { summary: "Toyota Japan", confidence: 0.9 },
];
const code = `${caller}
function Compare() {
 let requests=Array(Struct({company:Str(),market:Str()}));
 let reports=Array(Struct({summary:Str(),confidence:Num()}));
 requests.$set(${JSON.stringify(rows)});
 reports.$set(Parallel.fork(ResearchCompany.ref,requests));
 $instruct(\`Compare \${fmt(reports)}\`);
}
${target}`;

function create(spec = parallel) {
  return new Runtime({ hostModules: new Map([["parallel", spec]]) });
}
const dialog = () => EMPTY_DIALOG;
function issues(fn: () => unknown) {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(RuntimeRegistrationError);
    return (e as RuntimeRegistrationError).issues;
  }
  throw new Error("Expected a registration failure");
}

it("instantiates a record array from a private root and retries malformed host rows", () => {
  for (const value of [reports, reports.slice(0, 1), []]) {
    const spec: typeof parallel = JSON.parse(JSON.stringify(parallel));
    const runtime = create(spec);
    spec.members = {};
    runtime.add(source, parse(code)).init();
    let brief = actionProgress(runtime.enterArc(main, dialog));
    const call = brief.hostCalls[0]!;
    expect(call.arguments).toEqual(["arc:companies:ResearchCompany", rows]);
    for (const bad of [
      [{}],
      [{ summary: "x" }],
      [{ summary: "x", confidence: "bad" }],
    ]) {
      brief.hostCalls[0]!.arguments[0] = main;
      brief = actionProgress(
        runtime.progress(brief, {
          move: "proceed",
          hostCalls: { [call.id]: { status: "resolved", value: bad } },
        }),
      );
      expect(brief.issues).toEqual([
        expect.objectContaining({
          kind: "invalid-item",
          reasonCode: "host-call-result-type",
        }),
      ]);
      expect(brief.hostCalls[0]?.id).toBe(call.id);
      expect(brief.traversals[0]!.cells.reports).toBeUndefined();
    }
    brief.hostCalls[0]!.arguments[0] = main;
    const next = actionProgress(
      runtime.progress(brief, {
        move: "proceed",
        hostCalls: { [call.id]: { status: "resolved", value } },
      }),
    );
    expect(next.traversals[0]!.cells.reports).toEqual(value);
    expect(next.instructions[0]?.text).toContain("Compare");
    for (const row of value)
      expect(next.instructions[0]?.text).toContain(row.summary);
  }
});
it("checks each dependent call at its own root and requires a direct reference", () => {
  const register = (body: string) =>
    create().add(
      source,
      parse(
        `${caller} function Compare(){${body}} ${target} function B(args={count:Num()},returns={ok:Bool()}){}`,
      ),
    );
  register(
    'Parallel.$run(B.ref,{count:1}); Parallel.$run(ResearchCompany.ref,{company:"x",market:"y"});',
  ).init();
  for (const body of [
    'Parallel.$run(B.ref,{company:"x",market:"y"});',
    'Parallel.$ref("arc:companies:B");',
    "let s=Str(); s.$set(B.ref); Parallel.$ref(s);",
    "Parallel.$ref(true ? B.ref : ResearchCompany.ref);",
    "let box=Struct({ref:Str()}); Parallel.$ref(box.ref);",
  ]) {
    expect(issues(() => register(body))).toContainEqual(
      expect.objectContaining({ code: "HOST_ARGUMENT_TYPE" }),
    );
  }
  expect(
    issues(() =>
      register(
        "let result=Struct({ok:Bool()}); result.$set(Parallel.output(ResearchCompany.ref));",
      ),
    ),
  ).toMatchObject([{ code: "CELL_VALUE_TYPE" }]);
  expect(() => register("Parallel.$ref(B.ref); function B(){}")).toThrow(
    /INVALID_ARC_REF/,
  );
});
it("checks imported signatures at init and supports retry after a missing import", () => {
  const make = (args: string, result: string) =>
    create().add(
      source,
      parse(`${caller} import {ResearchCompany as R} from "external";
     function Compare(){ let answer=Struct({${result}}); answer.$set(Parallel.run(R.ref,${args})); $instruct("done"); }
     function Other(){}`),
    );
  const hostModules = new Map([["parallel", parallel]]);
  const imported = `${caller} import {ResearchCompany as R} from "external";`;
  const localChecks = parse(`${imported}
    function Compare(){ Parallel.$ref(R.ref); Parallel.$output(Compare.ref); }`);
  expect(analyzeDocument(localChecks, { hostModules })).toMatchObject({
    issues: [],
    requiresPostBindingValidation: false,
  });
  const document = parse(`${imported}
    function Compare(){
      function Child(){ Parallel.$run(R.ref,{company:"a",market:"b"}); }
    }
    function Other(){ Parallel.$output(Other.ref); }`);
  expect(analyzeDocument(document).requiresPostBindingValidation).toBe(false);
  const analysis = analyzeDocument(document, { hostModules });
  expect(analysis.issues).toEqual([]);
  expect(analysis.requiresPostBindingValidation).toBe(true);
  const external = parse(`"arc"; ${target}`);
  const bound = analyzeDocument(document, {
    hostModules,
    resolveImportedArc: () => external.roots[0],
  });
  expect(bound.issues).toEqual([]);
  expect(bound.requiresPostBindingValidation).toBe(false);
  const input = '{company:"a", market:"b"}';
  const output = "summary:Str(), confidence:Num()";
  const runtime = make(input, output);
  expect(issues(() => runtime.init())).toContainEqual(
    expect.objectContaining({ code: "UNRESOLVED_IMPORT" }),
  );
  runtime.add("external", external);
  for (const [r, error] of [
    [make("{company:1}", output), "HOST_ARGUMENT_TYPE"],
    [make(input, "ok:Bool()"), "CELL_VALUE_TYPE"],
  ] as const) {
    r.add("external", external);
    expect(issues(() => r.init())).toMatchObject([
      { phase: "document", source, code: error },
    ]);
  }
  const first = actionProgress(runtime.init().enterArc(main, dialog));
  expect(first.hostCalls[0]!.arguments[0]).toBe("arc:external:ResearchCompany");
});
it("restores direct host actions only with their bound root and complete captured rows", () => {
  const start = () =>
    create()
      .add(
        source,
        parse(`${caller} function Compare(){ Parallel.$run(A.ref, {x:"x"}); }
     function A(args={x:Str()}){} function B(args={x:Str()}){}`),
      )
      .init();
  const brief = actionProgress(start().enterArc(main, dialog));
  const saved = JSON.stringify(brief.traversals);
  const restart = (json: string) =>
    start().start(JSON.parse(json) as ArcTraversalSet, dialog);
  expect(() =>
    restart(saved.replace("arc:companies:A", "arc:companies:B")),
  ).toThrow(/ArcRef/);
  expect(() => restart(saved.replace('"x":"x"', '"x":3'))).toThrow(
    /operation parameter/,
  );
  const rt = start();
  const valid = actionProgress(rt.start(JSON.parse(saved), dialog));
  expect(valid.hostCalls).toEqual(brief.hostCalls);
  expect(
    rt.progress(valid, {
      move: "proceed",
      hostCalls: {
        [valid.hostCalls[0]!.id]: { status: "resolved", value: false },
      },
    }),
  ).toMatchObject({ outcome: "covered" });
});

it("captures nested projections by parameter identity and validates declaration placement", () => {
  const spec = hmd.define({
    mix: (
      _fixed = hmd.Bool(),
      a = hmd.ArcRef(),
      b = hmd.ArcRef(),
      _data = hmd.Struct({
        history: hmd.Array(hmd.ArgsOf(a)),
        current: hmd.ReturnsOf(b),
      }),
      _more = hmd.Omittable(hmd.Tuple([hmd.ReturnsOf(a), hmd.ArgsOf(b)])),
    ) => hmd.Array(hmd.Struct({ reply: hmd.ReturnsOf(a) })),
  });
  const op = spec.members.mix!;
  if (op.kind !== "operation") throw new Error("missing operation");
  expect(JSON.parse(JSON.stringify(op))).toEqual({
    kind: "operation",
    parameters: [
      { type: "boolean" },
      { type: "arcRef" },
      { type: "arcRef" },
      {
        type: "struct",
        fields: {
          history: { type: "array", element: { type: "argsOf", parameter: 1 } },
          current: { type: "returnsOf", parameter: 2 },
        },
      },
      {
        type: "omittable",
        spec: {
          type: "tuple",
          elements: [
            { type: "returnsOf", parameter: 1 },
            { type: "argsOf", parameter: 2 },
          ],
        },
      },
    ],
    returns: {
      type: "array",
      element: {
        type: "struct",
        fields: { reply: { type: "returnsOf", parameter: 1 } },
      },
    },
  });
  const roots: { signature?: NodeSignature }[] = [
    {},
    { signature: { args: { x: { type: "number" as const } }, returns: {} } },
    { signature: { args: {}, returns: { y: { type: "boolean" as const } } } },
  ];
  expect(
    instantiateHostOperationSpec(op.parameters[3]!, (i) => roots[i]),
  ).toMatchObject({
    kind: "resolved",
    spec: {
      fields: {
        history: { element: { fields: { x: { type: "number" } } } },
        current: { fields: { y: { type: "boolean" } } },
      },
    },
  });
  expect(
    instantiateHostOperationSpec(op.returns!, (i) => roots[i]),
  ).toMatchObject({
    kind: "resolved",
    spec: { element: { fields: { reply: { type: "struct", fields: {} } } } },
  });
  expect(
    instantiateHostOperationSpec(op.parameters[1]!, () => {
      throw new Error("Unexpected reference lookup");
    }),
  ).toEqual({
    kind: "resolved",
    spec: { type: "arcRef" },
  });
  expect(
    instantiateHostOperationSpec(op.parameters[3]!, () => undefined),
  ).toEqual({
    kind: "deferred",
    parameter: 1,
  });
  expect(
    instantiateHostOperationSpec(op.parameters[3]!, (index) =>
      index === 2
        ? { signature: { args: {}, returns: { bad: { type: "index" } } } }
        : undefined,
    ),
  ).toMatchObject({ kind: "invalid", parameter: 2 });
  const root = { type: "arcRef" };
  const marker = { type: "argsOf", parameter: 0 };
  for (const [parameters, returns] of [
    [[root], root],
    [[{ type: "array", element: root }], undefined],
    [[{ type: "tuple", elements: [root] }], undefined],
    [[{ type: "struct", fields: { root } }], undefined],
    [[{ type: "omittable", spec: root }], undefined],
    [[{ type: "string" }], marker],
    [[{ ...marker, parameter: 1 }, root], undefined],
    [[root], { ...marker, extra: 1 }],
    [[root], { type: "array", element: { type: "array", element: marker } }],
    ...[-1, 0.5, 2, NaN, "0"].map((parameter) => [
      [root],
      { type: "returnsOf", parameter },
    ]),
  ]) {
    const invalid = {
      kind: "namespace",
      members: {
        mix: { kind: "operation", parameters, ...(returns ? { returns } : {}) },
      },
    };
    expect(validateHostModuleSpec(invalid).length).toBeGreaterThan(0);
    expect(() => create(invalid as typeof parallel)).toThrow(
      /INVALID_HOST_MODULE_SPEC/,
    );
  }
  expect(() =>
    hmd.define({
      // @ts-expect-error A struct field cannot be an ArcRef parameter.
      bad: (_x = hmd.Struct({ ref: hmd.ArcRef() })) => {},
    }),
  ).toThrow(/ArcRef/);
  expect(() =>
    hmd.define({
      // @ts-expect-error Tuple elements cannot be ArcRef parameters.
      bad: (_x = hmd.Tuple([hmd.ArcRef()])) => {},
    }),
  ).toThrow(/ArcRef/);
  let foreign: ReturnType<typeof hmd.ArcRef>;
  hmd.define({
    a: (a = hmd.ArcRef()) => {
      foreign = a;
    },
  });
  expect(() => hmd.define({ b: () => hmd.ArgsOf(foreign) })).toThrow(/ArcRef/);
  expect(() =>
    // @ts-expect-error JavaScript callers still need capture validation.
    hmd.define({ bad: (_x = hmd.Array(hmd.ArcRef())) => {} }),
  ).toThrow(/ArcRef/);
  expect(() =>
    hmd.define({
      // @ts-expect-error ArcRef parameters must be required.
      bad: (a = hmd.ArcRef(), _x = hmd.Omittable(a)) => hmd.ArgsOf(a),
    }),
  ).toThrow(/ArcRef/);
});

it("diagnoses unrepresentable channels only for the selected root namespace", () => {
  const script = (body: string) =>
    parse(
      `${caller} function Compare(){${body}} function A(args={at:Index()},returns={}){}`,
    );
  create().add(source, script("Parallel.$output(A.ref);")).init();
  expect(
    issues(() => create().add(source, script("Parallel.$check(A.ref,{});"))),
  ).toMatchObject([
    {
      code: "HOST_CHANNEL_PROJECTION",
      message: expect.stringContaining('args["at"]'),
    },
  ]);
  for (const spec of [
    { type: "dialogCursor" as const },
    { type: "index" as const },
  ]) {
    expect(
      instantiateHostOperationSpec({ type: "returnsOf", parameter: 0 }, () => ({
        signature: { args: {}, returns: { x: spec } },
      })),
    ).toMatchObject({ kind: "invalid", parameter: 0 });
  }
  expect(
    instantiateHostOperationSpec({ type: "argsOf", parameter: 0 }, () => ({
      signature: { args: { isUnset: { type: "string" } }, returns: {} },
    })),
  ).toMatchObject({ kind: "invalid" });
});

it("instantiates trigger return specs independently and retries only the bad projected result", () => {
  const runtime = create()
    .add(
      source,
      parse(`${caller}
 function One(){ this.trigger=()=>Parallel.check(A.ref,{id:3}); }
 function Two(){ let report=Struct({ok:Bool()}); this.trigger=()=>{report.$set(Parallel.output(A.ref)); return report.ok;}; }
 function A(args={id:Num()},returns={ok:Bool()}){}`),
    )
    .init();
  const first = runtime.startTrigger([], dialog);
  const one = first.hostCalls.find((c) => c.operation === "check")!;
  const two = first.hostCalls.find((c) => c.operation === "output")!;
  const retry = runtime.progressTrigger(first, {
    hostCalls: {
      [one.id]: { status: "resolved", value: false },
      [two.id]: { status: "resolved", value: { ok: "wrong" } },
    },
  });
  expect(retry.hostCalls.map((c) => c.id)).toEqual([two.id]);
  expect(retry.issues).toContainEqual(
    expect.objectContaining({ reasonCode: "host-call-result-type" }),
  );
  expect(
    runtime.progressTrigger(retry, {
      hostCalls: { [two.id]: { status: "resolved", value: { ok: true } } },
    }).matched,
  ).toBe(toArcRef(source, "Two"));
});

it("validates imported projections in maps and trigger hooks without deferring fixed operands", () => {
  const imported = `${caller} import {ResearchCompany as R} from "external";`;
  const body = "let answer=Struct({ok:Bool()});";
  for (const site of [
    "let items=Array(Str()); items.$map(()=>{answer.$set(Parallel.output(R.ref));});",
    "this.trigger=()=>{answer.$set(Parallel.output(R.ref)); return answer.ok;};",
  ]) {
    const runtime = create().add(
      source,
      parse(`${imported} function Compare(){ ${body} ${site} }`),
    );
    runtime.add("external", parse(`"arc"; ${target}`));
    expect(issues(() => runtime.init())).toMatchObject([
      { code: "CELL_VALUE_TYPE" },
    ]);
  }
  const mixed = hmd.define({
    call: (root = hmd.ArcRef(), _row = hmd.ArgsOf(root), _flag = hmd.Bool()) =>
      hmd.ReturnsOf(root),
  });
  expect(
    issues(() =>
      create(mixed).add(
        source,
        parse(
          `${imported} function Compare(){Parallel.$call(R.ref, {}, "wrong");}`,
        ),
      ),
    ),
  ).toMatchObject([{ code: "HOST_ARGUMENT_TYPE" }]);
});

it("distinguishes uninstantiable, void and concrete host return specs in producer inference", () => {
  const document =
    parse(`${caller} import {ResearchCompany as R} from "external";
    function Compare(){ Parallel.$output(R.ref); }`);
  const call = document.roots[0]!.statements[0];
  if (call?.kind !== "host-call") throw new Error("Expected a host call");
  const modules = new Map([["parallel", parallel]]);
  const missingDeclaration = instantiateHostOperationReturnSpec(
    new Map(),
    call,
    () => undefined,
  );
  const missingImport = instantiateHostOperationReturnSpec(
    modules,
    call,
    () => undefined,
  );
  expect(missingDeclaration).toBe("uninstantiable");
  expect(missingImport).toBe("uninstantiable");
  expect(resolveProducer(call, { cells: [] })).toEqual({ kind: "dynamic" });
  expect(
    resolveProducer(call, {
      cells: [],
      hostCallReturnSpec: () => missingImport,
    }),
  ).toEqual({ kind: "dynamic" });

  const noResult = hmd.define({ output: (a = hmd.ArcRef()) => {} });
  const empty = instantiateHostOperationReturnSpec(
    new Map([["parallel", noResult]]),
    call,
    () => undefined,
  );
  expect(empty).toBe("void");
  expect(
    resolveProducer(call, {
      cells: [],
      hostCallReturnSpec: () => empty,
    }),
  ).toEqual({ kind: "unusable" });

  const root = parse(`"arc"; ${target}`).roots[0]!;
  const concrete = instantiateHostOperationReturnSpec(
    modules,
    call,
    () => root,
  );
  expect(concrete).toEqual({ type: "struct", fields: root.signature!.returns });
  expect(
    resolveProducer(call, {
      cells: [],
      hostCallReturnSpec: () => concrete,
    }),
  ).toEqual({
    kind: "fact",
    fact: { kind: "site", spec: concrete },
  });
});

it("derives the return spec of a host brief from its canonical arguments", () => {
  const tools = hmd.define({
    nested: {
      fixed: () => hmd.Str(),
      empty: () => {},
      output: (a = hmd.ArcRef(), b = hmd.ArcRef()) =>
        hmd.Struct({
          first: hmd.ReturnsOf(a),
          second: hmd.ReturnsOf(b),
        }),
    },
  });
  const modules = new Map([["tools", tools]]);
  const runtime = new Runtime({ hostModules: modules })
    .add(
      "x",
      parse(
        '"arc"; function A(args={},returns={ok:Bool()}){} function B(args={},returns={count:Num()}){} function C(args={},returns={at:Index()}){}',
      ),
    )
    .init();
  function result(operation: string, ...args: string[]) {
    const call: HostCallBrief = {
      id: "call",
      sourceRef: "node:x:A",
      module: "tools",
      target: ["nested"],
      operation,
      arguments: args,
      hostParams: undefined,
    };
    return hostCallReturnSpec(modules, call, (ref) => runtime.nodeForRef(ref));
  }
  expect(result("fixed")).toEqual({ type: "string" });
  expect(result("empty")).toBeUndefined();
  expect(result("output", "arc:x:B", "arc:x:A")).toEqual({
    type: "struct",
    fields: {
      first: { type: "struct", fields: { count: { type: "number" } } },
      second: { type: "struct", fields: { ok: { type: "boolean" } } },
    },
  });
  expect(() => result("unknown")).toThrow(/tools\.nested\.unknown/);
  expect(() => result("output", "arc:x:A", "arc:x:C")).toThrow(
    /tools\.nested\.output/,
  );
  for (const invalid of ["node:x:B", "arc:x:Missing"]) {
    expect(() => result("output", "arc:x:A", invalid)).toThrow(
      /tools\.nested\.output.*argument 1/,
    );
  }
});

it("checks an optional dependent parameter only when supplied", () => {
  const spec = hmd.define({
    check: (a = hmd.ArcRef(), row = hmd.Omittable(hmd.ArgsOf(a))) => hmd.Bool(),
  });
  const program = (input: string) =>
    parse(`${caller} import {B} from "lib";
    function Compare(){ Parallel.$check(B.ref${input}); }`);
  const lib = parse('"arc"; function B(args={at:Index()}){}');
  const omitted = program("");
  expect(
    analyzeDocument(omitted, { hostModules: new Map([["parallel", spec]]) })
      .requiresPostBindingValidation,
  ).toBe(false);
  const runtime = create(spec).add(source, omitted).add("lib", lib).init();
  expect(
    actionProgress(runtime.enterArc(main, dialog)).hostCalls[0]!.arguments,
  ).toEqual(["arc:lib:B"]);
  const supplied = create(spec)
    .add(source, program(", {at:0}"))
    .add("lib", lib);
  expect(issues(() => supplied.init())).toMatchObject([
    { code: "HOST_CHANNEL_PROJECTION" },
  ]);
});

it("checks mapped host arguments in a copied node against the imported Arc", () => {
  const runtime = create()
    .add(
      source,
      parse(`${caller} import {ResearchCompany as R} from "lib";
    function Compare(){ $enter(newcopy(Work)); }
    function Work(){
      let requests=Array(Struct({company:Str(),market:Str()}));
      requests.$set(${JSON.stringify(rows)});
      requests.$map(()=>{Parallel.$run(R.ref,span.item);});
    }`),
    )
    .add("lib", parse(`"arc"; ${target}`))
    .init();
  let brief = settleTransitions(runtime, runtime.enterArc(main, dialog));
  const ids = new Set<string>();
  for (const row of rows) {
    const pending = actionProgress(brief);
    const call = pending.hostCalls[0]!;
    expect(call.arguments).toEqual(["arc:lib:ResearchCompany", row]);
    ids.add(call.id);
    brief = settleTransitions(
      runtime,
      runtime.progress(pending, {
        move: "proceed",
        hostCalls: { [call.id]: { status: "resolved" } },
      }),
    );
  }
  expect(ids.size).toBe(rows.length);
  expect(brief).toMatchObject({ outcome: "covered" });
});
