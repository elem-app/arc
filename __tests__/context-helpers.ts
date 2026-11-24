import { parse } from "../src/parser/index.js";
import {
  arc,
  EMPTY_DIALOG,
  TestRuntime as Runtime,
  settleTransitions,
} from "./helpers.js";

export const CONTEXTS = [
  "action",
  "trigger",
  "guard",
  "effects",
  "instruction resolveWhen",
  "instruction deflectWhen",
  "enterLoop resolveWhen",
  "catchDeflection",
  "catchInterruption",
  "invoke",
  "map",
  "filterMap",
  "owned child",
  "imported arc",
] as const;
export type Context = (typeof CONTEXTS)[number];
export const SOURCE = "context-main";
export const IMPORT = "context-library";

export function programInContext(
  context: Context,
  declarations: string,
  statements: string,
  success: string,
) {
  let body: string;
  switch (context) {
    case "trigger":
      body = `this.trigger = () => { ${statements} return ${success}; };`;
      break;
    case "guard":
      body = `this.guard = () => { ${statements} };`;
      break;
    case "effects":
      body = `this.effects = () => { ${statements} };`;
      break;
    case "instruction resolveWhen":
      body = `$instructLoop("apply", { resolveWhen: () => { ${statements} return ${success}; } });`;
      break;
    case "instruction deflectWhen":
      body = `$instruct("apply", { deflectWhen: () => { ${statements} return !(${success}); } });`;
      break;
    case "enterLoop resolveWhen":
      body = `$enterLoop(Child, { resolveWhen: () => { ${statements} return ${success}; } }); function Child() {}`;
      break;
    case "catchDeflection":
      body = `let waiting = Bool(); this.catchDeflection = () => { ${statements} return false; }; $observeOrAsk(waiting);`;
      break;
    case "catchInterruption":
      body = `this.${context} = () => { ${statements} return true; }; $instruct("finish");`;
      break;
    case "invoke":
      body = `invoke(() => { ${statements} });`;
      break;
    case "map":
    case "filterMap":
      body = `let items = Array(Str()); items.$set(["member"]); items.$${context}(() => { ${statements} });`;
      break;
    default:
      body = statements;
  }
  const subject = `${declarations} ${body}`;
  if (context === "owned child" || context === "guard")
    return {
      main: `"arc"; function Main() { $enter(Child); function Child() { ${subject} } }`,
    };
  if (context === "imported arc")
    return {
      main: `"arc"; import { Work } from "${IMPORT}"; function Main() { $enter(Work); }`,
      library: `"arc"; function Work() { ${subject} }`,
    };
  return { main: `"arc"; function Main() { ${subject} }` };
}

export function runtimeFor(source: ReturnType<typeof programInContext>) {
  const runtime = new Runtime().add(SOURCE, parse(source.main));
  if (source.library) runtime.add(IMPORT, parse(source.library));
  return runtime.init();
}

export function enter(runtime: Runtime) {
  return settleTransitions(
    runtime,
    runtime.enterArc(arc(SOURCE, "Main"), EMPTY_DIALOG),
    EMPTY_DIALOG,
  );
}
