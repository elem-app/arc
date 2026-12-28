# Arc Scripts

Arc is a language for encoding structured information graphs. Arc scripts center around **nodes** — a self-contained unit of state, logic, and content. Nodes compose into trees. The runtime walks those trees and yields structured briefs that a host application resolves.

Arc has a familiar function-and-block surface syntax, but its semantics are its own. Arc scripts can only be executed by the Arc runtime.

## Document Structure

An Arc script is a `.arc` file, or a `.arc.js` file when JavaScript editor tooling is useful. Arc intentionally uses a JavaScript-shaped surface syntax, so authors can lean on JavaScript grammar familiarity for functions, blocks, imports, calls, conditions, and template literals. Do not infer JavaScript runtime behavior: Arc accepts only the documented subset, and each construct has the Arc semantics defined in this spec.

The first statement of a standalone Arc script must always be the Arc directive:

```js
"arc";
```

Each function declaration defines a **node**; each document root-level node is an **arc**:

```js
"arc";

// This defines an arc
function HeavyMetal() {
  // This is a node
  function Artists() {
    // ...
  }
}

// This is another arc
function HipHop() {}
```

Arcs are `import`-able by default; `export` is not part of the Arc language:

```js
import { HipHop } from "music";
```

See [Composition](#composition) for details about how arcs and nodes compose.

[Host modules](#host-modules) are imported from sources beginning with `host:` and bound to locally chosen names:

```js
import Random from "host:rng";
```

`Random` is a local name chosen by the script.

## Execution Model

Arc scripts are interpreted by the Arc runtime. The runtime handles control flow according to the action graph, and it works together with a supplied host which drives the runtime and handles semantic work or external effects.

```text
┌────────────┐                    ┌─────────┐                        ┌──────┐
│            │                    │         │  ── delegates to ──▶   │      │
│ Arc script │ ◀── interprets ──  │ Runtime │                        │ Host │
│            │                    │         │  ◀──── drives ──────   │      │
└────────────┘                    └─────────┘                        └──────┘
```

The runtime does not advance on its own like an event loop in a separate process or thread. A useful analogy is a kernel: The host drives runtime entry, the runtime interprets the graph and decides what work is now reachable and delegates some to the host. Delegated work later hands new facts back for the runtime to interpret and drives the runtime forward.

A node's action graph, its executable logic, is the unit the runtime interprets. The runtime works through the graph until it reaches an action it cannot resolve itself, then delegates that action in one of two ways:

- to the host, for actions whose outcome must be supplied externally;
- to another node or arc's action graph, for `$enter(...)` and `$enterLoop(...)`.

Delegated work produces inputs back to the runtime, such as a host report or an entered node's resulting state. The runtime interprets those inputs and decides whether the current action resolves normally.

When the delegated action resolves, the runtime continues executing the action graph.

Work delegated to the host is described in a **brief**, and the host answers with a report. One pass through the action graph is a **walk**. Resolved actions stay resolved, so a later walk does not repeat them.

A **runtime error** **poisons** the traversal: the arc stops permanently, and the host receives the cause. A violation that can be found before the script runs is rejected at that point instead.

## Nodes

A node (function) body contains four sections, in order:

1. **Config statements** — `this.*` assignments that set metadata and hooks.
2. **Cell declarations** — typed state scoped to this node.
3. **Action graph** — the executable logic that progresses through runtime walks.
4. **Child node declarations** — nested function declarations.

Config, cells, and child declarations are **declarative** — they define fixed structure. The action graph is the only part that progresses through the brief/report cycle.

### String Conventions

Arc gives literal string syntax its meaning from the use site.

At semantic-text use sites — `$instruct(...)`, `$instructLoop(...)`, `judge(...)`, `$observe(...)`, `$observeOrAsk(...)`, `this.guidance`, `this.deflectWhen`, an instruction or `$enterLoop` `resolveWhen` / `deflectWhen`, cell `observing`, and host-call arguments declared as semantic text — authors may use either a string literal or a template literal. Template interpolation can mention `Dialog.user`/`Dialog.self` (and their shorthand forms `user`/`self`), artifacts, host variables, and ordinary value expressions. When this text is handed to the host, Arc renders ordinary value expressions to text and preserves semantic references for the host to render or route.

Semantic templates render lazily. A template is stored unevaluated where it is authored and renders each time its text is emitted to the host, using inner values current at that emission. A declaration-site template such as a cell's `observing` may therefore mention cells that are unset at declaration; an interpolation is a runtime error only when a render reaches it while its value is unset.

At value-expression use sites — for example `cell.$set(...)`, conditionals, comparisons, and hook returns — string and template literals produce ordinary string values. An artifact interpolation contributes its logical path. Semantic references such as `${Dialog.user}`/`${user}`, `${Dialog.self}`/`${self}`, and host variables are rejected.

### Numeric Conventions

Stored numeric values are finite and represent negative zero as zero. Numeric inputs to non-arithmetic operations must also be finite, except that `Num.isFinite(...)` may inspect a non-finite arithmetic result. Integer-only positions—such as integer observations, array indices, and `Index()` values—additionally require a JavaScript safe integer: an integral number from JavaScript's `Number.MIN_SAFE_INTEGER` through `Number.MAX_SAFE_INTEGER`, inclusive.

Individual use sites may impose further numeric requirements. If runtime execution reaches a use site with a value that does not satisfy its requirements, the traversal may poison. For example, an array index must be non-negative and select an existing element, while an `Index()` return cannot accept a fraction or a negative value.

### Arrow Functions

Arc uses arrow functions for hooks and authored resolution logic. An arrow may use either a block body or a concise expression body. In a value-returning position, `() => expression` is shorthand for `() => { return expression; }`.

### Config Statements

`this.*` assignments at the start of a node body.

| Config | Type | Description |
| --- | --- | --- |
| `this.displayName` | string literal | Optional human-facing label. Presentation metadata only. |
| `this.description` | string literal | Brief summary. |
| `this.guidance` | string literal or template literal | Standing guidance carried on action-stage semantic work emitted by this node. |
| `this.forgetfulEntry` | boolean literal | Default `false`. When `true`, each new entry is forgetful; see [Targets](#targets). This setting does not start a new entry when an ordinary canonical entry reaches an already-covered target. |
| `this.trigger` | arrow function | Trigger condition for dormant arcs. See [Trigger](#thistrigger). |
| `this.deflectWhen` | string literal, template literal, or arrow function | Default deflection policy inherited by instruction actions in this node subtree. See [DeflectWhen](#thisdeflectwhen). |
| `this.catchDeflection` | arrow function | Deflection interception hook for the current node. See [CatchDeflection](#thiscatchdeflection). |
| `this.catchInterruption` | arrow function | Interruption interception hook for pending node work. See [CatchInterruption](#thiscatchinterruption). |
| `this.guard` | arrow function | Explicit state guard. See [Guard](#thisguard). |
| `this.effects` | arrow function | Finalization actions, including observations and host calls. See [Effects](#thiseffects). |
| `this.hostParams` | literal payload | Host-interpreted metadata for dialog projection and semantic work. See [Host Params](#host-params). |

Each config may be assigned at most once in a node. A duplicate assignment is a parse error.

`this.guidance` supplies standing context for action-stage semantic work emitted by the declaring node. Trigger semantic work neither evaluates nor carries this guidance. It follows the semantic-text rules in [String Conventions](#string-conventions); each node supplies its own guidance.

Structural identity comes from the function declaration identifier, not metadata.

- `function HeavyMetal() {}` — structural identifier is `HeavyMetal`
- `this.displayName = "Heavy Metal"` — presentation metadata only
- `$enter(HeavyMetal)` and `HeavyMetal.state` resolve by structural identifier or import binding

A **reference name** in Arc source is either a local node declaration identifier or a local import binding.

### Cells

Cells are a node's persistent typed state. Each cell is scoped to the node that declares it and holds a typed inner value.

Inner values are written only through dedicated channels: `cell.$set(...)`, a resolved `$observe(...)` or `$observeOrAsk(...)` report, and `returns` committed by a covered `$enter(...)` (see [Control Transfer](#control-transfer)).

`$set(...)` stores a deep copy of its value and keeps no connection to the cells that value was read from. After `people[0].$set(person)`, a later write to `person` or to `people[0]` changes only that target, and the same holds for a cell read inside a struct or array literal, such as `person.$set({ name: nickname })`.

A cell starts _unset_ and stays so until a write action provides its inner value. An artifact declaration with a path instead initializes on first entry. A cell becomes unset again when `cell.$unset()` resolves. Using a cell in a value position attempts its inner value: a set cell produces the inner value, while an unset cell resolves only where [Operators](#operators) define a result for an unset operand, and any other evaluation of it raises a runtime error. Member forms target the cell itself rather than its inner value and stay available while unset: `cell.isUnset()` reports whether the cell is unset, and `$set`, `$unset`, `observing`, and observation calls work the same way on set and unset cells.

Cells are declared with `let` inside a node body:

```js
let interest = Enum(["cold", "lukewarm", "curious", "enthusiastic"], {
  observing: `how interested is ${user} in heavy metal`,
});

let musicSurfaced = Bool({
  observing: `has ${user} mentioned a specific band or song`,
});

let topic = Str({
  observing: `what topic has ${user} mentioned`,
});

let skill = Num({
  observing: `how skilled ${user} feels at this`,
  observeAs: { kind: "integer", min: 1, max: 10 },
});

let startedAt = Dialog.Cursor();

let researchLog = Artifact("research-log.md");
let reportName = Str();
let report = Artifact(`reports/${reportName}.md`);
```

`observing` declares the question the host answers when the cell is observed. See [Observations](#observations).

| Cell type | Description | Params |
| --- | --- | --- |
| `Enum(values, config?)` | Ordered string enum. Comparisons use ordinal position. | `values` is an array of string literals. |
| `Bool(config?)` | True/false flag. |  |
| `Str(config?)` | Arbitrary plain string value. |  |
| `Num(config?)` | IEEE-754 number. |  |
| `RangedInt(min, max, config?)` | Authoring shorthand for an integer-observed `Num`. | `min` and `max` are safe integers. |
| `Union(members, config?)` | One value admitted by ordered member specs. See [unions](#unions). | `members` is an array of at least two constructed scalar specs. |
| `Dialog.Cursor()` | Snapshot of a scoped dialog cursor. |  |
| `Artifact(path?, config?)` | Nominal host artifact value, optionally initialized from a logical path. | `path` is an optional string-valued expression. |
| `Array(elementCell)` | Ordered list with a fixed scalar, union, struct, or artifact element spec. See [Arrays](#arrays). | `elementCell` is a constructed scalar declaration, `Union(...)`, `Struct(...)`, or `Artifact(config?)`. |
| `Struct(fields, config?)` | Record of named observable fields. See [structs](#structs). | `fields` is an object literal of constructed observable cells. |

The optional `config` object supports `observing`, a string literal or template literal. `Num` additionally supports `observeAs`, which constrains values accepted from observation reports:

```js
let confidence = Num({
  observing: `rate ${user}'s confidence`,
  observeAs: { kind: "number", min: 0, max: 1 },
});

let attempts = Num({
  observing: `how many attempts ${user} has made`,
  observeAs: { kind: "integer", min: 0 },
});
```

`observeAs` has exactly one of these shapes:

- `{ kind: "number", min?, max? }` accepts numeric observations, including fractions.
- `{ kind: "integer", min?, max? }` accepts safe-integer observations. Omitted bounds extend to the corresponding end of the safe-integer range.

Bounds are inclusive, finite, and ordered. Integer-observation bounds must themselves be safe integers. `observeAs` governs observation reports only: it does not constrain `$set(...)`, `args`/`returns`, arithmetic, or any other in-Arc value flow. Those paths may write a fraction or a value outside the observation bounds.

`RangedInt(min, max, config?)` is shorthand for `Num({ ...config, observeAs: { kind: "integer", min, max } })`. Its `min` and `max` must be ordered safe integers, and its config supports `observing` but not another `observeAs`. For example, a `let cell = RangedInt(1, 10)` observation must be an integer from 1 through 10, while `cell.$set(10.5)` and `cell.$set(20)` are valid direct writes.

`Enum`, `Bool`, `Str`, `Num`, `RangedInt`, `Artifact`, `Union`, `Struct`, and arrays of these element types are observable. `$observe(...)` and `$observeOrAsk(...)` accept only these types, whether observed singly or in a group.

Enum ordering comparisons use **ordinal position** within the declared values array. For `Enum(["cold", "lukewarm", "curious", "enthusiastic"])`, `interest >= "lukewarm"` is true when `interest` is `"lukewarm"` (index 1), `"curious"` (index 2), or `"enthusiastic"` (index 3). Equality and inequality compare the produced strings directly, so they do not require matching Enum declarations or membership of a literal operand.

`Dialog.Cursor`s are local value cells. They are set with `cell.$set(Dialog.cursor)` and used as the receiver or argument of the `cursor.*TurnsSince(...)` methods.

`Artifact()` declares an unset value cell. `Artifact(path)` declares the same cell with an initializer evaluated once on first entry, after binding `args` and in declaration order. Both forms accept an optional config, for example `Artifact({ observing: "Which report?" })`. The path expression must resolve to a nonempty workspace-relative string with no `..` segment. A single dot denotes the workspace directory. Arc preserves the supplied spelling, including a leading or internal `./`. An initializer may read a string channel directly, such as `let report = Artifact(args.reportPath)`, or project an earlier artifact through a value template, such as ``let derived = Artifact(`root/${source}`)``.

Artifact construction snapshots its path. The constructor does not retain or subscribe to the cells read by its path expression, so changing one of those cells later does not change the stored artifact. An author who wants to refresh an artifact cell constructs and writes a new value explicitly, for example `artifact.$set(Artifact(linkedPath))` after `linkedPath` changes.

Artifact values otherwise follow ordinary value-cell semantics and compare equal when their logical paths are equal. In a value-position template literal, an artifact contributes its logical path as ordinary string text. In semantic text, it remains a structured artifact reference for the host.

The same `Artifact(path)` syntax constructs an artifact value in an ordinary value position, such as `researchLog.$set(Artifact(linkedPath))` or ``researchLog.$set(Artifact(`archive/${slug}.md`))``. The path is required in a value position, and construction runs when the expression is reached. Any expression that resolves to a string is accepted, and a path known not to be a string is rejected. Host work in the path, such as a host call, completes before Arc validates the resulting string and before the surrounding write or return can mutate its destination. `$enter(...).args` stays a channel-binding map, so an inline constructor must first be written to an artifact cell before that cell is bound as an argument.

Arc checks each cell and return write against its destination before the script runs. A write that can never succeed is rejected. A write that depends on the runtime value is checked before mutation. For example, a string literal outside an `Enum`'s values is rejected, while a `Str` cell can be written to an `Enum` cell when its value is a member at runtime.

Channel bindings are stricter because they carry every future value: a `Str` cannot bind to an `Enum` channel.

#### Unions

`Union([SpecA(), SpecB(), ...], config?)` declares a union cell with at least two ordered member specs. Union is a distinct declaration kind alongside scalar, Array, and Struct declarations. Members are constructed Bool, Str, Enum, Num, or RangedInt declarations. Authors write a flat member list; nested unions are rejected. Members follow their enclosing position's constructor rules and cannot be Index, Array, Struct, Artifact, or Dialog.Cursor. A union starts unset; its members declare alternatives rather than independently initialized cells. The optional config contains `observing`.

```js
let meetingHour = Union([Num(), Enum(["no_preference"])], {
  observing: `${user}'s preferred meeting hour, or an explicit lack of preference`,
});
let hours = Array(Union([Num(), Enum(["no_preference"])]));
let request = Struct({ hour: Union([Num(), Enum(["no_preference"])]) });
```

A set union holds the concrete scalar admitted by at least one member. Overlapping, redundant, and shadowed members are valid. Each destination uses its own declaration. The value carries no member index or tag. Struct and array schemas remain fixed when a union leaf changes value.

One-time writes admit the actual value: a numeric `meetingHour` can be written to a Num destination, while `"no_preference"` cannot. A write that can never succeed is rejected before the script runs, and any other write is checked against the runtime value. Bindings require every provider value to fit the receiver. A union of Num and an Enum answer cannot provide a Num argument, but can receive a Num return. Receiver members may collectively cover an Enum provider. These rules recurse through fixed containers.

Union observation asks for one value. Its question belongs to the whole union; member constructors cannot declare `observing`. Members may carry `observeAs`. A report is accepted when any member accepts it, including that member's `observeAs`. `observeAs` does not affect later writes or how the value is ordered. An explicit Enum answer is never inferred from an unknown outcome.

Equality compares the value a union holds like any other value. To branch on what a destination spec accepts, test the value with `satisfies`.

```js
if (meetingHour.satisfies(Num())) {
  nextHour.$set(meetingHour + 1);
}
```

A guard controls execution but does not narrow the declared type. Arithmetic, boolean positions, `Num.isFinite(...)`, and regex tests check the actual value at runtime. Scalar formatting and primitive-array interpolation apply to the actual value.

Ordering also uses the held value. A string orders by the first member that admits it: by declared position when that member is an `Enum`, and lexicographically when it is a `Str`. Ordering does not fall back to a later member, so a `Union([Enum(["low", "high"]), Str()])` holding `"low"` cannot be ordered against `"outside"`. Member order therefore matters only for a string that more than one member admits.

Channels accept unions without observation config. Index is eligible as a standalone channel and cannot be a union member. Host parameters and returns accept the same flat unions, authored through `hmd.Union`.

#### Arrays

`Array(elementCell)` declares an array cell whose inner value is an ordered list of one element shape. The element is a constructed scalar declaration — `Bool`, `Str`, `Enum`, or `Num`, including the `RangedInt(...)` shorthand — a `Union(...)`, a `Struct(...)`, or `Artifact(config?)`. The element guarantee is declared once and applies to every stored member:

```js
let findings = Array(Str({ observing: `a finding ${user} mentioned` }));
let scores = Array(Num({ observeAs: { kind: "integer", min: 1, max: 5 } }));
let people = Array(Struct({ name: Str(), age: Num() }));
let artifacts = Array(Artifact());
```

The element's `observing` is the per-item extraction question. An artifact element takes an optional observation config. `Array(Str)` (a bare constructor), a nested array, and extra arguments are parse errors.

An array cell holds a whole list value and supports:

- whole-value `$set(...)` and `$unset()`,
- `items + more` to concatenate two arrays. For example, `items.$set(items + [item])` appends one element to a set array,
- `items[index]` as an element-value read,
- `items[index].$set(...)` as an existing-element cell write,
- `items.length` as a non-negative-safe-integer read,
- `items.isUnset()`,
- observation as a whole collection or as one existing element.

An action cell target is a lexical cell name followed by zero or more accesses into its inner value. A direct target such as `items` addresses the whole cell; `items[i]` addresses one element and evaluates `i` when the action reaches it. Only arrays and structs support access paths in cell targets.

An element target must select an existing position. `$set(...)` replaces that element without changing its siblings. `$observe(items[i])` briefs and writes the element using its type and `observing` question. `$unset()` remains a whole-cell operation: `items[i].$unset()` is a parse error because array values are dense and have no unset element slots. An array literal takes its element type from the write that uses it, as in `items.$set(["a", "b"])` or `artifacts.$set([Artifact("a.md")])`, and each element is validated against that type before mutation.

Equality and inequality compare arrays element by element, in order, and each pair of elements compares like any other two values. The shared unset-comparison rule applies (equality involving an unset array is `false`, inequality is `true`). Whole arrays support `+` for concatenation. Ordering, numeric operations, and boolean evaluation require other operand types.

Indexing, targeting an element, or reading `length` on an unset array is a runtime error. An index must resolve to a non-negative safe integer and select an existing position; other values and positions outside the current array are runtime errors. Index expressions may use arithmetic over literals and locally available values, such as `items[i + 1]` and `items[i + 1].$set(value)`. They cannot contain a host call or another expression that requires host resolution.

A whole-array write and an element write must match the array's element type and are validated before mutation. An element observation must also satisfy a scalar element's `observeAs`; a direct write does not.

#### Structs

`Struct(fields, config?)` declares a cell whose inner value is a record of named fields. Each field is declared with a constructed observable cell — `Bool`, `Str`, `Enum`, `Num`, `RangedInt(...)`, `Artifact(...)`, `Union(...)`, an observable `Array(...)`, or a nested `Struct(...)` — and may carry its own `observing` question. The config `observing` is the question for the whole record:

```js
let request = Struct(
  {
    destination: Str({ observing: `where ${user} wants to travel` }),
    preferences: Struct({
      seating: Str({ observing: `the seating ${user} prefers` }),
      accessible: Bool(),
    }),
    tags: Array(Str()),
  },
  { observing: `${user}'s travel request` },
);
```

A field name is an identifier or string key. `isUnset`, a `$`-prefixed name, an unsafe object key such as `__proto__`, a repeated name, a spread, and a `Dialog.Cursor` field are parse errors.

A struct is set when it holds a complete record, in which every declared field holds a value, recursively; otherwise the whole struct is unset. `request.isUnset()` reports whether the record is held. `isUnset()` applies to a whole cell, so `request.destination.isUnset()` is a parse error. An empty `Struct({})` holds `{}` when set and follows the ordinary cell lifecycle.

`request.destination` and `request["destination"]` read a field. A member name is interpreted by the receiver's declaration, so a field named `state` or `length` reads that field, and a name the struct does not declare is a parse error. A field of an unset struct is unset, so `request.destination == "Tokyo"` is `false` while `request` is unset.

Fields are also cell targets:

- `request.$set({ ... })` replaces the whole record. The object must supply every declared field; a missing or undeclared field is rejected before mutation, statically for an object literal.
- `request.preferences.$set({ ... })` and `request.destination.$set(value)` replace one subtree or field of a set record and preserve its siblings.
- `$unset()` applies only to a whole cell, so `request.preferences.$unset()` is a parse error.

Writing or observing a field of an unset struct is a runtime error, raised before the value expression is evaluated or any brief is emitted.

`$observe(request)` briefs the declared fields with their questions, and the held record when the struct is set. A reported value is a complete record. A field target such as `$observe(request.preferences)` observes that subtree of a set record.

Equality and inequality compare two structs field by field, recursively, regardless of the order in which fields were declared or written. Structs with different field names are unequal. An unset struct follows the shared unset-comparison rule. Ordering and direct template interpolation of a whole struct are rejected; use `fmt(value, config?)` for its textual representation or read a field.

An `Array(Struct(...))` element is a complete record. `people[0].name` and `span.item.name` read element fields, including nested fields. Whole-array writes, element writes such as `people[0].$set({ name: "Ada", age: 36 })`, and element-field writes such as `people[0].name.$set("Ada")` follow the struct write rules. Observing a struct-element array asks for a list of complete records, each field described by the element's declaration.

### Expressions

Arc expressions are shared across value positions, including `if` tests, hook returns, `cell.$set(...)` values, template interpolations, and expression-position host calls. They support:

- Value-bearing cell references — `interest`, `musicSurfaced`, `startedAt`
- Array element and struct field reads — `items[i]`, `request.destination`, `people[i].name`
- Array concatenation — `[1, 2] + [3]` yields `[1, 2, 3]`.
- Numeric arithmetic — `subtotal + tax`, `distance / duration`, `i + 1`, `-offset`
- Numeric finiteness checks — `Num.isFinite(arith)`
- Comparisons — `interest >= "lukewarm"`, `ready == true`
- Node state checks — `Spark.state == State.COVERED`
- Semantic checks — ``judge(`semantic question`)``
- Host calls — `Dice.roll(20)`, `Store.flags.enabled()`
- Artifact construction — `Artifact("report.md")`, ``Artifact(`reports/${slug}.md`)``
- Value formatting — `fmt(request)`, `fmt(people, { array: { style: "json" } })`
- Regex tests — `/pattern/flags.test(target)` (e.g., `/music|band/i.test(Dialog.lastUserMessage)`)
- Cursor turn differences — `Dialog.cursor.userTurnsSince(startedAt)`, `endedAt.totalTurnsSince(startedAt)`
- Value admission — `request.hour.satisfies(Num())`
- Unset checks — `topic.isUnset()`, `startedAt.isUnset()`
- Logical composition — `&&`, `||`, `!`
- Ternary conditionals — `ready ? "continue" : "wait"`

A **boolean position** — an `if` test, the operands of `&&`, `||`, and `!`, a ternary test, and a `this.trigger`, `this.catchDeflection`, `this.catchInterruption`, `resolveWhen`, or `deflectWhen` return — accepts only a boolean value, without coercion. A comparison, `x.satisfies(spec)`, `Num.isFinite(...)`, `&&` / `||` / `!`, `judge(...)`, a regex `.test(...)`, `.isUnset()`, `this.deflection.escaped(...)`, and a set `Bool` cell are booleans; a `Str`, `Num`, `Enum`, `Dialog.Cursor`, artifact, array, or struct value is not, and must be compared explicitly — `count > 0`, never `count`.

A non-boolean value in a boolean position is rejected at parse time when its type is statically known, and poisons the traversal at runtime otherwise. An unset `Bool` used bare poisons the traversal too — its type passes the parse check, but there is no boolean to read — so either compare it (`== true` / `== false`, which are `false` on an unset cell) or ensure it is set before the bare read.

`x.satisfies(spec)` returns true when `x` holds a value that the supplied spec accepts for a write. An unset value or a mismatch gives false. The receiver may be a named cell, a typed channel such as `args.hour` or `returns.hour`, a struct field, an array element, or `span.item`. Use one bare channel spec as the argument, for example `Num()`, `Enum(["low", "high"])`, or `Array(Str())`. A value may satisfy several specs. A field of an unset struct reads as unset. An invalid array access, such as indexing an unset array or reading past its end, raises the ordinary read error.

#### Operators

Operators combine cell values and literals into a result. Arc supports numeric arithmetic, array concatenation, comparisons, and logical operators.

Every numeric literal must be finite. For example, `1e309` and `-1e309` are rejected.

Numeric arithmetic uses JavaScript number operations without JavaScript coercion:

| Operator  | Meaning          |
| --------- | ---------------- |
| `+`       | addition         |
| `-`       | subtraction      |
| `*`       | multiplication   |
| `/`       | division         |
| `%`       | remainder        |
| unary `-` | numeric negation |

Binary `+` accepts two numbers or two arrays. On arrays it produces a fresh array with the left elements followed by the right elements, preserving order and duplicates. An empty array is the identity on either side. The operands may have different element types. For a typed array write, Arc checks each operand against the destination array spec. At runtime the write validates every member of the final array before storing it. For example, `[1] + ["x"]` can be written to `Array(Union([Num(), Str()]))`. Writing it to `Array(Num())` fails static validation.

The other arithmetic operators require numeric operands. Operators use normal JavaScript precedence and associativity without operand coercion. An incompatible pair known before execution is an authoring error. A dynamically incompatible pair poisons the traversal.

Division always uses ordinary numeric division: `6 / 3` is `2` and `5 / 2` is `2.5`, and either result may be written to a `Num` cell.

Arithmetic expressions producing non-finite values, such as `0 / 0` or `2 * 1e308`, are not themselves poison, but such values cannot be used in most cases. A non-finite write, comparison, interpolation, array index, or value sent to the host, poisons the traversal.

To guard against such poisoning, use `Num.isFinite(expr)` as a precheck. It returns a boolean indicating whether `expr` is finite. The consuming position may impose additional constraints that `Num.isFinite()` cannot check, such as requiring a safe integer. `Num.isFinite()` accepts only a numeric argument; it neither coerces another value nor suppresses an error raised while evaluating the argument. Applying it to an unset cell follows the ordinary unset-read rule and poisons the traversal as well.

Comparison operators pair two values and produce a boolean:

- Equality — `==` and `!=` — is structural: two values are equal when they have the same shape and contents, whatever their declarations. Values of different kinds, such as a number and a string, are therefore never equal, and nothing is coerced, so `1 == "1"` is `false`. Two empty arrays are equal whatever their element types. `Dialog.Cursor`s cannot be compared. A comparison that can never be equal is legal, and Arc reports it as a lint warning. Numeric equality is exact, with no rounding tolerance. Scalars are otherwise equal when their values are identical, artifacts are equal when their logical paths are equal, arrays are equal when they hold the same elements in the same order (see [Arrays](#arrays)), and structs are equal when their fields are equal (see [Structs](#structs)). When either operand is an unset cell, `==` is `false` and `!=` is `true`.
- Ordering — `>`, `>=`, `<`, and `<=` — compares magnitude. Numbers order numerically, strings order lexicographically, and `Enum` values order by declared position. When one operand is an `Enum`, the other must be a member literal, an `Enum` with the same values in the same order, or a value that is a member at runtime; a `Str` cell is rejected. When either operand is an unset cell, all four are `false`. Artifacts, arrays, and structs have no ordering.

`&&` and `||` are logical conjunction and disjunction over boolean operands, producing a boolean. Each short-circuits: `&&` evaluates its right operand only when its left is `true`, and `||` only when its left is `false`, so a blocking or effectful right operand runs only where the left has not already decided the result.

`!` returns the negation of its operand.

The ternary `test ? consequent : alternate` returns its consequent when the test is `true` and its alternate otherwise, evaluating only the branch it returns. Unlike `&&` and `||`, it selects a value: its branches may be any type.

#### Formatting values

A template literal in a value position renders each interpolation to text and produces an ordinary string. Primitive values render as text. Primitive arrays render their elements joined with commas and no surrounding delimiters, and an empty array produces empty text. An artifact contributes its logical path. A whole artifact array and a struct are rejected.

`fmt(value, config?)` provides an alternative and more refined way to convert a concrete value into an ordinary string. Use it to interpolate whole structs and arrays, control array layout, or encode a string as JSON. The input may be any supported value expression, including a cell, field, array element, typed channel, `span.item`, literal, arithmetic, conditional, or another formatting result:

```js
$instruct(`explain ${fmt(people, { array: { parentheses: "[]" } })}`);
summary.$set(fmt(request));
```

Formatting reads the input at its evaluation site and returns text without changing it. The result can be used wherever an ordinary string-valued expression is accepted. In a semantic template, the input cannot require host work. In other value positions, host work in the input completes before formatting. A position that accepts only local expressions, such as an array index, applies that limit to the input.

The call takes one value argument and an optional static configuration object. Omitted configuration and `{}` have the same defaults:

| Setting | Default | Meaning |
| --- | --- | --- |
| `array.separator` | `", "` | Text between recursively formatted elements. |
| `array.parentheses` | `""` | One of `""`, `"[]"`, `"()"`, or `"{}"`; the empty string uses no delimiters. |
| `array.style` | Omitted | `"json"` serializes the entire array subtree as JSON. |
| `struct.style` | `"json"` | Serializes the entire struct subtree as JSON. |
| `str` | `"bare"` | `"bare"` preserves string contents; `"json"` produces a quoted, escaped JSON string literal. |

Array layout settings and `array: { style: "json" }` are mutually exclusive. An empty array in default layout produces empty text; in JSON style it produces `[]`. A set empty struct produces `{}`. Keys must be non-computed identifier or string-literal properties; setting values must be the specified string literals or nested configuration objects. Duplicate or unknown keys, spread, shorthand, methods, accessors, dynamic settings, extra arguments, and invalid modes are authoring errors. Every setting is validated even when shadowed or unused.

Formatting descends from the outer value inward. The first subtree-wide style controls its entire subtree. JSON style encodes descendants directly as JSON data and takes precedence over their configuration. Array layout controls only its enclosing delimiters and separator, delegating element rendering to the child rules. Configuration property order does not affect precedence.

| Expression | Result contents for people named Ada and Grace |
| --- | --- |
| `fmt(people)` | `{"name":"Ada"}, {"name":"Grace"}` |
| `fmt(people, { array: { parentheses: "[]" } })` | `[{"name":"Ada"}, {"name":"Grace"}]` |
| `fmt(people, { array: { style: "json" }, str: "bare" })` | `[{"name":"Ada"},{"name":"Grace"}]` |

The default struct JSON style also governs nested arrays and string fields, so a struct's nested array uses JSON brackets even when array layout elsewhere uses empty delimiters. JSON output is compact. Array order and each evaluated record's `Object.keys` order are preserved. Finite numbers render independently of locale, with negative zero represented as `0`.

Calls compose through nesting: each outer call formats the inner call's string value using fresh defaults. For a person named Ada, `fmt(person)` and `fmt(fmt(person), { str: "bare" })` both produce `{"name":"Ada"}`. `fmt(fmt(person), { str: "json" })` produces `"{\"name\":\"Ada\"}"`. Repeated calls with `str: "json"` add an encoding layer each time. An array of formatted strings remains an array of strings under JSON style; an array of struct values produces JSON objects directly.

Strings and Enum values use `str`; booleans and finite numbers use their ordinary textual values. Arrays and structs format recursively. An artifact formats as its logical path, using the `str` setting or an enclosing JSON style. A value with a declared type is validated against that declaration before rendering, including its exact fields and nested types. `Dialog.Cursor`, `null`, malformed payloads, unset values, and non-finite numbers fail formatting. These failures produce no formatted result for a consuming write or host emission.

When using conditionals as the first argument of `fmt()`, every branch must produce a value that `fmt()` supports.

`fmt` is reserved for the built-in and cannot name a node, cell, or import binding. Struct fields, channel names, and imported host operations may use the name `fmt`.

### Action Graph

The action graph is the executable part of a node body. It contains actions and the control flow that routes between them.

The Arc runtime executes the graph's authored control flow. Work requiring host or child coordination may suspend execution until the host supplies a report or the child finishes.

Resolved-once actions are always prefixed with `$`, as can be seen below in `$instruct(...)`, `cell.$set(...)`, and `Memoir.facts.$apply(...)`. Once a `$` action resolves, subsequent runs of its containing node bypass it unless its execution context explicitly gives it fresh action state — for example, a forgetful entry or a new run of an enclosing `invoke(...)`.

#### Action Forms

Some action forms are statement-only. Others can also appear inside expressions.

Statement forms:

- `$observe(target, question?, options?)` — extraction from the host context.
- `$observeOrAsk(target, question?, options?)` — extraction with fallback to asking a participant of the run.
- `$observe({ cellA, cellB }, options?)` and `$observeOrAsk({ cellA, cellB }, options?)` — grouped extraction of several cells as one action.
- `target.$set(value)` — typed direct-cell or existing-array-element write.
- `cell.$unset()` — clear a cell's inner value.
- `$instruct(text, { deflectWhen?, hostParams? })` — one-shot instruction.
- `$instructLoop(text, { resolveWhen, deflectWhen?, hostParams? })` — sticky instruction with authored resolution logic.
- `$enter(Target)` — enters a node or arc target.
- `$enter(Target, { args, returns })` — enters a node or arc target with explicit input/output cell wiring.
- `$enterLoop(Target, { resolveWhen, args?, returns? })` — repeatedly enters a target until the caller-authored loop condition resolves true.
- `arr.$map(callback, results?)` — runs a callback once per array element, optionally building a new array.
- `arr.$filterMap(callback, results?)` — collects the outputs of elements that set `span.result`.

Expression-capable forms:

- ``judge(`semantic question`)`` — returns a boolean answer to a question about the conversation.
- `fmt(value, config?)` — converts a value into an ordinary string.
- Host calls through imported `host:*` modules — yields a host-provided value. See [Host Modules](#host-modules).

`$observe()`, `target.$set(...)`, and `cell.$unset()` can also appear in hooks. Hooks can use expression-capable forms in their expressions. `this.catchDeflection` and `this.catchInterruption` hooks also allow `$observeOrAsk(...)`.

#### Host Params

`this.hostParams` sets the node's base parameters for dialog reads and semantic work. Each entered node starts with its own declaration, or no parameters if omitted. The host decides how the effective parameters select a conversation and handle each work item.

The value may be any scalar literal or an array or object of scalar literals with non-computed keys. Numeric entries use direct unsigned literal syntax; signed numeric expressions are not part of the `hostParams` grammar. Template literals are also not valid inside `hostParams`.

Instructions and observations inherit their enclosing parameters unless they supply `hostParams`. When both values are objects, Arc shallowly merges their fields with the inner fields taking precedence. Otherwise the inner value replaces the outer value. The enclosing scope resumes as soon as the action returns.

Every `Dialog` read uses the effective `hostParams` of the current scope. This applies when interpolating instruction text, observation questions and standing guidance, and when evaluating instruction hooks, observation targets and metadata.

```js
function Main() {
  this.hostParams = { workerRole: "writer", workspace: "draft" };
  let approved = Bool();
  $instructLoop(`Review ${Dialog.lastUserMessage}`, {
    hostParams: { workerRole: "reviewer" },
    resolveWhen: () => {
      $observe(approved, `Audit ${Dialog.lastUserMessage}`, {
        hostParams: { workerRole: "auditor" },
      });
      return approved && judge(`Ready to publish ${Dialog.lastUserMessage}?`);
    },
  });
  $instruct(`Publish ${Dialog.lastUserMessage}`);
}
```

On a host that projects dialogs by `workerRole`, the review and judgment read the reviewer's conversation, the audit reads the auditor's, and publication reads the writer's. All three retain `workspace: "draft"`. The answer still writes `Main`'s `approved` cell.

#### Observations

An observation asks the host for a target's value and writes the reported value into the target. `$observe(...)` extracts the value from the host context. `$observeOrAsk(...)` extracts it the same way and falls back to asking a participant of the run. The observation's question determines who is asked.

```js
let topic = Str({ observing: `what topic ${user} has mentioned` });
let depth = RangedInt(1, 5, { observing: `how deep ${user} wants to go` });

$observe(topic);
$observe(topic, `which topic ${user} raised most recently`);
$observeOrAsk(depth);
$observe(topic, { hostParams: { workerRole: "reviewer" } });
$observe({ topic, depth });
$observeOrAsk({ topic, depth }, { hostParams: { workerRole: "writer" } });
```

The optional final object accepts only `hostParams`. Place it after the target or explicit question. All fields in a group share one scope.

A target is an observable cell or a position inside one: an array element such as `items[i]`, a struct field such as `request.destination`, or an element field such as `people[0].name`. A position inside a cell requires that cell to be set. `args`, `returns`, and `span` are not observation targets.

##### Observation Questions

The question the host answers comes from the first of these that exists:

1. An explicit string or template question supplied as the second argument.
2. The target's declared `observing`.
3. The default text `observe <target>`, such as `observe request.destination`.

Where a target declares its question depends on the target:

| Target | Declared question |
| --- | --- |
| Scalar, artifact, or union cell | `observing` in the declaration config, or a later `cell.observing = ...` assignment. |
| Array cell or element | The element's `observing`, as in `Array(Str({ observing: ... }))`. For a whole array, it is the per-item question. |
| struct cell | `observing` in the struct config, which asks for the whole record. Each field's own `observing` is briefed with it. |
| struct field | The field's own `observing`. |

A second definition of a target's `observing` is a parse error. A question for one call replaces only the target's own question, so struct field questions stay as declared. A trigger can observe an artifact path before a workspace is selected. Every question emitted by the trigger, including inherited and nested field questions, must be renderable without an artifact mention.

##### Observation Results

`$observe(...)` leaves each named target holding a reported value or unchanged. `$observeOrAsk(...)` completes only when each named target holds a reported value. A named target is written as a whole, so a struct or array receives a complete value or none.

- `$observe(target)` writes a reported value. An `unknown` report consumes the action and preserves any existing value.
- `$observeOrAsk(target)` writes only a reported value. Any other report writes nothing, and the observation resurfaces.

A reported value must satisfy the target's type and `observeAs`. A report that fails this check writes nothing, and the observation is emitted again.

The host receives the target's current value when it has one. A prior `$set(...)` supplies that value and does not resolve the observation.

##### Grouped Observation

`$observe({ a, b })` and `$observeOrAsk({ a, b })` observe several cells as one resolved-once action. The object literal binds cells by same-name binding: each entry is a shorthand property naming an observable cell, and a renamed entry such as `{ x: age }`, a computed key, or a spread is a parse error. Each cell is observed with its own declared question, so the grouped forms take no question argument.

The action is atomic. The host extracts the whole set in one inference and reports every cell in one report, and the runtime applies that report as a unit and holds no per-cell progress. A `$observe({ ... })` report writes its resolved cells together and leaves each `unknown` cell unchanged. A `$observeOrAsk({ ... })` report that leaves any cell pending re-emits the whole group and writes nothing until one report resolves every cell.

#### Instructions

Instruction actions are authored guidance that the runtime hands to the host. Instruction application and authored `deflectWhen` / `resolveWhen` checks are independent report channels: a host may report either one first or both together.

Arc supports three instruction forms:

```js
$instruct(`Mention heavy metal naturally.`);

$instructLoop(`Keep developing this topic.`, {
  resolveWhen: `${self} has covered the topic enough`,
});

$instruct(`Mention this once.`, {
  hostParams: {
    mode: "background",
  },
  deflectWhen: `${user} clearly does not want this topic`,
});
```

The instruction's `hostParams` apply to its text, standing guidance and hooks. The instruction text may be a string literal or template literal. Template instruction text may interpolate semantic mentions such as `user`, `self`, and artifacts, plus value expressions such as cells, comparisons, and ternary conditionals.

`resolveWhen` and `deflectWhen` define authored instruction semantics:

- A string literal or template literal desugars to `return judge(...)`.
- An arrow function uses the same hook statement subset as `this.trigger`: `if` / `else`, labeled blocks, labeled `break`, `$observe(...)`, `cell.$set(...)`, `cell.$unset()`, and `return <expression>`.
- Expressions inside those functions may use cells, `judge(...)`, host calls, regex tests, and logical composition.

Authoring rules:

- `$instructLoop(...)` is sticky and requires `resolveWhen`.
- `$instruct(...)` is one-time and does not support `resolveWhen`.
- `deflectWhen` is optional on both forms.
- If an instruction omits `deflectWhen`, it inherits the nearest node-level `this.deflectWhen`, if any.

Execution semantics:

1. The runtime emits the instruction text along with the semantic checks its `deflectWhen` and `resolveWhen` currently need.
2. The host reports the instruction's application and/or semantic results needed by the checks.
3. The runtime evaluates `deflectWhen` if possible, followed by `resolveWhen`.
4. If `deflectWhen` becomes true, the runtime marks `$instruct` resolved if application has been reported, or `$instructLoop` resolved if `resolveWhen` is true, then requests host acknowledgement before beginning deflection handling. A resolved instruction does not repeat if the deflection is caught.
5. If `deflectWhen` is false or absent, `$instruct` resolves when application is reported, and `$instructLoop` resolves when `resolveWhen` becomes true. A false `resolveWhen` starts another iteration.
6. While `deflectWhen` remains unresolved, the instruction stays pending and retains any application or `resolveWhen` result already received.

Only the semantic checks currently reachable from `deflectWhen` / `resolveWhen` are asked at any one time.

#### Control Flow

- `if`/`else` — conditional branching based on cell state, `ReferenceName.state`, `judge()` results, or regex tests.
- `label: { ... }` — a labeled block that establishes a lexical control-flow region.
- `break label;` — exits the nearest enclosing labeled block whose label matches.

Labels are only allowed on block statements. `break` must specify a label. Labels and labeled `break` are supported in the main action graph and hook arrow functions.

Example:

```js
branch: {
  if (interest >= "lukewarm") {
    $enter(Spark);
    break branch;
  }

  $enter(Surface);
}

$enter(Afterward);
```

If `interest >= "lukewarm"` is true, control exits the `branch` block after `$enter(Spark)` and continues at `$enter(Afterward)`. Otherwise the walk falls through to `$enter(Surface)` before leaving the block.

#### Batching

Use `batch(...)` to make independent work available to the host together. The host may execute that work concurrently without violating Arc’s execution order, consolidate compatible instructions, or process them sequentially.

`batch(...)` takes one or more direct calls to `$instruct`, `$instructLoop`, `$observe` or `$observeOrAsk`, including grouped observations. Use it wherever an instruction can appear in an action graph. Each member advances independently. A loop can start another lap while another member still has an open check. The batch completes when every member resolves. Place dependent work after the batch.

```js
let deadline = Str();
batch(
  $instruct("Prepare the outline.", { hostParams: { workerRole: "writer" } }),
  $instructLoop("Verify sources.", {
    hostParams: { workerRole: "researcher" },
    resolveWhen: "Are all sources verified?",
  }),
  $observeOrAsk(deadline, "What is the deadline?"),
);
$instruct(`Finish the proposal by ${deadline}.`);
```

The writer can prepare the outline while the researcher verifies sources and the host asks for the deadline. The final instruction uses the deadline, so it follows the batch.

Each member keeps its own resolved-once state and scope. A rewalk skips resolved members. Members share cells. Arc applies writes in argument order within one report and in acceptance order across reports.

If any member deflects, the containing node deflects. A catch restarts all unfinished members, including instructions awaiting checks. Completed actions and committed writes stand.

After an interruption, unfinished members resume where they stopped. Applied instructions awaiting checks do not repeat, and outstanding host calls and observations remain pending.

#### Arrow Invocation

`invoke(() => { ... })` runs an attached action-graph body inline. The invocation itself does not carry resolved-once semantics, and each run treats the `$` actions in its body as unresolved. If a run blocks, a later report resumes that run.

```js
invoke(() => {
  ready.$set(interest >= "lukewarm");
});
```

The body shares the enclosing node's cell scope: it declares no cells of its own and reads and writes the enclosing node's cells directly. The body admits the full node-body action-graph dialect — `$enter(...)`, `$enterLoop(...)`, `$instruct(...)`, `$instructLoop(...)`, and a nested `invoke(...)`, alongside `cell.$set(...)`, `cell.$unset()`, `$observe(...)`, `$observeOrAsk(...)`, `judge(...)` (in expressions), and `if` / `label` / `break`. Labels and `break` are local to the body.

Not supported: `return`, parameters or call arguments, the `function`-expression form, and `let` / `this.*` / `function` declarations inside the body. These are rejected at parse time — the body is a pure action graph over the enclosing scope.

#### Map

Both `arr.$map(callback, results?)` and `arr.$filterMap(callback, results?)` run a zero-argument callback once per input element. When a results target is supplied, `$map` requires one output per input element and `$filterMap` allows the callback to skip an element. Without a target, both forms run for effects only.

Inside the callback, the `span` channel names the current element:

- `span.item` — the current element's value.
- `span.index` — the current element's zero-based position.
- `span.result` — this element's output, written with `span.result.$set(value)`. It exists only when `results` is bound.

The primary form enters a node per element, wiring `span` through the node's channels:

```js
input.$map(
  () =>
    $enter(newcopy(Op), {
      args: { in: span.item, idx: span.index },
      returns: { out: span.result },
    }),
  output,
);
```

`span.item` and `span.index` bind into a child's `args`; `span.result` binds as a `returns` sink the child writes (see [Args and Returns](#args-and-returns)). `span.item` and `span.index` are read-only `args` sources, and `span.result` is a `returns` sink only. A value transform can write `span.result` directly instead: `() => span.result.$set(expression)`.

`span.item` has the receiver's element type and `span.result` has the `results` element type. A write of an incompatible type is rejected before the script runs rather than failing at runtime — `intCell.$set(span.item)` where the receiver holds strings, or `span.result.$set(0)` where `results` holds strings.

The callback admits the same actions as an `invoke` body — control flow, `cell.$set(...)`, observations, instructions, `$enter(...)`, `$enterLoop(...)`, and a nested `invoke(...)`. Every `$enter(...)` target in the callback must be `newcopy(...)`, so each element runs its own copy.

The receiver may be an array cell, a typed `args` or `returns` array channel, or an array field of a struct cell or channel. The optional `results` target is an array cell or an array field of a set struct cell, such as `request.tags`. It may be the receiver itself. Both actions are resolved once and commit the output to the target in one write, in input order, after every callback completes.

- With a target, a `$map` callback that finishes with `span.result` unset raises a runtime error.
- With a target, `$filterMap` skips an element whose callback finishes with `span.result` unset. If every input is skipped or the input is empty, the target is set to `[]`, even if it was previously unset.
- Without a target, referencing `span.result` in either form is a parse error.

```js
input.$set([1, 0, 1, 0]);
input.$filterMap(() => {
  if (span.item > 0) {
    span.result.$set(span.item);
  }
}, output);
// output is [1, 1].
```

The callback may block on an observation, an instruction, or an entered child that waits on the host. Elements run one at a time, and a blocked element resumes where it left off on the next report. A deflection escaping an element aborts the map action, discarding any outputs earlier elements produced, and reaches the node's `this.catchDeflection`, where `escaped(...)` matches the callback's authored target. Cell writes and host-call actions that earlier elements already resolved stay resolved.

#### Resolution Rules

Different actions and expressions resolve as follows:

| Form | Resolution rule |
| --- | --- |
| `cell.$set(value)` | Resolves after the value expression is available and the typed write succeeds. |
| `cell.$unset()` | Resolves after clearing the inner value. |
| `$observe(target)` | Resolves after the host reports a value or `unknown`. |
| `$observeOrAsk(target)` | Resolves after the host reports a concrete value. |
| `$observe({ ... })` | Resolves after one report addresses every cell. |
| `$observeOrAsk({ ... })` | Resolves after one report resolves every cell. |
| `$instruct(...)` | Resolves after its per-id application report unless its effective `deflectWhen` deflects first. |
| `$instructLoop(...)` | Resolves when its `resolveWhen` evaluates true. While pending, the runtime checks reported `deflectWhen` evidence, `resolveWhen` evidence, and application reporting independently. |
| `$enter(Target)` | Resolves when the target traversal reaches `State.COVERED` or `State.SKIPPED`. Covered targets commit staged `returns`; skipped targets resolve without committing staged `returns`. |
| `$enterLoop(Target, { resolveWhen, ... })` | Resolves after a covered or skipped target iteration when the caller-side `resolveWhen` evaluates true. Otherwise the loop action remains pending or starts another target iteration. |
| `judge(...)` and expression-position host calls | Resolves when a host report supplies the result value. |
| `fmt(value, config?)` | Resolves after the input value is available and formatting succeeds. |
| `invoke(() => { ... })` | Does not carry resolved-once semantics. Each run treats the `$` actions in its body as unresolved; a blocked run resumes on the next report. |
| `arr.$map(callback, results?)`, `arr.$filterMap(callback, results?)` | Resolves after the callback has run for every element. With `results`, commits the constructed array in one write. A blocked element resumes on the next report. |

### Host Modules

Host modules let arcs interact with host-owned systems — rolling dice, reading feature flags, writing to memoir. Each module has a declared namespace and operation surface; the host supplies the implementations.

Host modules are imported from sources beginning with `host:` and bound to locally chosen names:

```js
import Random from "host:rng";
import Memoir from "host:memoir";
```

The local import alias cannot be a reserved Arc identifier. Reserved aliases are `$enter`, `$enterLoop`, `$instruct`, `$instructLoop`, `$observe`, `$observeOrAsk`, `Array`, `Artifact`, `Bool`, `Dialog`, `Enum`, `Index`, `Num`, `RangedInt`, `State`, `Str`, `Struct`, `Union`, `args`, `batch`, `fmt`, `forgetful`, `invoke`, `judge`, `newcopy`, `returns`, `self`, `span`, and `user`. This keeps the same Arc form unambiguous everywhere it is recognized.

The runtime associates every imported module with a typed operation surface. Each operation defines its ordered parameters and whether it returns a value. Arc authors consume that contract through host calls; how the host supplies it is outside the Arc script language.

A host module exposes a namespace under the imported binding. Arc reaches into that namespace through member access at any depth. A callable path such as `Random.next(...)` or `Random["dice-d6"].roll(...)` asks the host to perform an operation. A bare member path such as `Audience.supervisor`, `Audience.group.supervisor`, or `Audience["supervisor"]` mentions a host-owned symbolic variable. Paths may use dot segments or static string-literal bracket segments.

A host import can be used in three ways:

**Expression position** — a host call that asks the host for a value. The call blocks until the host reports back.

```js
let lucky = Bool();
lucky.$set(Dice["tables"].roll(20) >= 10);

if (lucky) {
  $instruct(`That was a critical hit.`);
}
```

**Action position** — a host call used for its host-side action. It is accepted anywhere an action statement is accepted, including direct node bodies, nested `if` and label blocks, `invoke(...)`, `$map(...)`, `$filterMap(...)`, and `this.effects`.

```js
Memoir.facts.$apply(`${user} survived the tavern brawl`);
```

An action-position host call statement must prefix the operation name with `$`, as in `Memoir.facts.$apply(...)`. It resolves once per logical action instance: the runtime remembers a pending invocation across retries and advances only after the host reports it resolved.

An expression-position host call requires a declared result compatible with the surrounding expression. Arc checks the returned value against that declaration before the script uses it. Action calls accept operations with or without a declared result and discard any returned value. The `$` marks the authored action use; it is not part of the host operation name, so `Memoir.facts.apply(...)` and `Memoir.facts.$apply(...)` both address the operation `memoir.facts.apply`.

**Template interpolation** — a host variable mentioned inside semantic text. The host variable carries a reference for the host to render or route when it consumes the text.

```js
import Audience from "host:audience";

$instruct(`Ask ${Audience["supervisor"]} whether the plan is acceptable.`);
```

Host variables are valid only inside template literals. `Audience.supervisor`, `Audience.group.supervisor`, and `Audience["group"]["supervisor"]` are host variables. Bracket segments must be static string literals, so `Audience[role]` is not a host variable. `Audience.supervisor()` is a host call, not a host variable, and follows the same static segment rule.

#### Call Arguments

Host-call arguments must follow the host module's declared contract, including argument count, required object fields, and accepted value types. Arc rejects statically detectable violations during registration. Violations discovered during execution cause a runtime error before the host call is emitted.

Cells supplied as arguments must be set when the call executes, including inside object fields and array elements. An omittable argument or field may be omitted; supplying an unset cell is an error.

Arguments must be renderable without further host work; a host call may not appear inside another host call's arguments, including inside nested objects or arrays.

Object and array arguments can nest according to the operation's contract:

```js
import Records from "host:records";

let title = Str();
title.$set("Review");

Records.$record({
  title,
  context: {
    instruction: `Ask ${user} to review this`,
  },
});
```

Object arguments use static named data properties. Field names must be nonempty, cannot begin with `$`, and cannot be `__proto__`, `prototype`, `constructor`, or `isUnset`. Duplicate keys, accessors, methods, computed keys, and spread are invalid.

For template literals, the host module's declaration determines whether the use site is a value use site or a semantic-text use site. The template literal must conform to that use.

## Hooks

Hooks are node config entries that control behavior beyond the action graph: when the arc activates, how pending instructions deflect, how deflections and interruptions are caught, whether a node should be entered, and what happens after actions resolve. `this.trigger`, `this.catchDeflection`, `this.catchInterruption`, `this.guard`, and `this.effects` are written as arrow functions; `this.deflectWhen` accepts either an arrow function or a template-literal shorthand.

### `this.trigger`

`this.trigger` is evaluated when the arc is dormant. It returns `true` to activate the arc for traversal. Only meaningful on arcs (top-level nodes).

```js
this.trigger = () => {
  if (
    this.enterCount == 0 &&
    /music|band/i.test(Dialog.lastUserMessage) &&
    judge(`${user} mentions music, bands, or concerts`)
  ) {
    $observe(interest);
    return true;
  }
  if (
    this.enterCount == 0 &&
    judge(`${user} asks about hobbies or interests`)
  ) {
    return true;
  }
  if (
    this.enterCount > 0 &&
    interest >= "lukewarm" &&
    judge(`${user} mentions music again`)
  ) {
    return true;
  }
  if (this.enterCount > 0 && /music/i.test(Dialog.lastUserMessage)) {
    return true;
  }
};
```

- `this.enterCount` — starts at `0`. Counts how many times this arc has been successfully activated after trigger evaluation. Trigger evaluation alone does not increment it.
- `judge()` and `$observe()` calls become part of the trigger brief and may be batched.
- `$observe()` calls execute only on the branch that returns `true`. Branches that do not match are not evaluated — their `$observe()` and `judge()` calls do not run.

### `this.deflectWhen`

`this.deflectWhen` defines the default deflection policy for instruction actions in the current node and its descendants. It is consulted only while a reachable instruction remains pending; it is not a node-entry hook like `this.guard`.

```js
this.deflectWhen = () => {
  if (judge(`${user} wants to leave this topic`)) {
    return true;
  }
};
```

It accepts the same authored forms as instruction-level `deflectWhen`; see [Instructions](#instructions).

Inheritance rules:

- A node's own instruction actions inherit `this.deflectWhen` by default.
- Child nodes inherit the nearest ancestor `this.deflectWhen` unless they define their own.
- An instruction-level `deflectWhen` overrides the inherited node default.

### `this.catchDeflection`

`this.catchDeflection` runs when a deflection reaches the current node. It can inspect the transient deflection context through the `this.deflection` channel, perform hook-local work such as `$observe(...)`, `$observeOrAsk(...)`, `judge(...)`, and `cell.$set(...)`, and return `true` to catch the deflection for this node.

```js
function Main() {
  let wantsPricing = Bool();

  this.catchDeflection = () => {
    if (
      this.deflection.escaped(ProductIntro) &&
      judge(`${user} wants pricing`)
    ) {
      wantsPricing.$set(true);
      return true;
    }
    return false;
  };

  if (wantsPricing == true) {
    $enter(Pricing);
    wantsPricing.$set(false);
  }

  $enter(ProductIntro);
}
```

Processing rules:

- `this.deflection.escaped(Target)` reports whether the pending deflection came up into the current node through one of its own `$enter(Target)`/`$enterLoop(Target)` sites. This form accepts only a bare node/import target. It does not accept `newcopy(Target)` or `forgetful(Target)` as the argument.
- Catch results follow the [deflection and interruption](#deflection-and-interruption) rules. In the example, catching sets `wantsPricing` so the node's next body pass reaches `Pricing`.

### `this.catchInterruption`

`this.catchInterruption` runs when a host interruption reaches the current node. It can perform hook-local work and return `true` to catch the interruption for this node.

```js
import Network from "host:network"; // Provides network tracking utility

function Main() {
  let workLocally = Bool();
  workLocally.$set(false); // Work with the network by default.

  this.catchInterruption = () => {
    if (this.interruption.id == "network-unavailable") {
      workLocally.$set(true);
      return true;
    }
    return false;
  };

  if (workLocally) {
    $enter(LocalWork);
  } else {
    Network.$trackHealth();
    $enter(NetworkDependentWork);
  }
}
```

Processing rules:

- The hook accepts the same statement forms as `this.catchDeflection`.
- `this.interruption.id` is the host-provided interruption identifier. `this.interruption.reason` is its explanation, or `""` when the host omits it. Both are read-only strings available only in this hook.
- Every reachable completed path must explicitly return a boolean. A bare return, fallthrough, `undefined`, or a nonboolean value is invalid.
- Catch results follow the [deflection and interruption](#deflection-and-interruption) rules. In the example, catching sets `workLocally` so the body takes the `LocalWork` branch; the already-resolved initialization does not reset the cell. `NetworkDependentWork` stays interrupted while `LocalWork` runs. If the graph later enters `NetworkDependentWork` again, it resumes from where it stopped.

### `this.guard`

`this.guard` chooses whether an entered node proceeds into its action graph or produces a node-state outcome.

```js
this.guard = () => {
  if (musicSurfaced) return State.SKIPPED;
};
```

The hook may return `State.SKIPPED`, `State.COVERED`, or `State.DEFLECTED`, or complete without a state. Its result is handled by the [execution flow](#execution-flow).

Guards make unconditional node-entry decisions. An `if` in the parent instead routes control within the parent's action graph.

### `this.effects`

`this.effects` defines the node's closing work: final cell writes, observations, and host calls. The [execution flow](#execution-flow) determines when it runs.

```js
import Memoir from "host:memoir";

this.effects = () => {
  $observe(interest);
  $observe(musicSurfaced);
  if (this.pendingState == State.DEFLECTED) {
    Memoir.facts.$apply(`${user} left before this node completed`);
    if (this.deflection.escaped(ProductIntro)) {
      Memoir.facts.$apply(`${user} left during the product introduction`);
    }
  }
  if (interest >= "curious") {
    musicSurfaced.$set(true);
  }
  if (interest >= "curious") {
    Memoir.attitude.$apply(`be more enthusiastic about music with ${user}`);
  }
  if (musicSurfaced == true) {
    Memoir.facts.$apply(
      `${user} has shown interest in specific heavy metal music`,
    );
  }
};
```

Processing rules:

- `this.pendingState` exposes the outcome being finalized: `State.COVERED` or `State.DEFLECTED`. It is available only inside `this.effects`.
- During deflected effects, `this.deflection.escaped(Target)` reports whether the deflection came through one of the node's own entries of `Target`. The `this.deflection` channel is unavailable during covered effects.
- `cell.$set(value)` performs a type-checked write.
- `cell.$unset()` clears the inner value.
- Host calls used as actions prefix the operation name with `$`, as in `Memoir.facts.$apply(...)`, and use the same protocol and action-state semantics as calls in the main action graph.

Effects statements execute sequentially. `$observe()` is best-effort: if the host reports `unknown`, execution continues without writing a new value.

## Composition

Arc has two distinct composition layers:

- **Structural composition (declaration-time)** — how nodes/arcs are declared and related in source.
- **Execution composition (runtime)** — how control transfers between declared units during traversal.

Structural composition uses two mechanisms, distinguished by ownership and scope:

**Child nodes** are function declarations nested inside a parent. They are owned by the parent — their traversal state is stored inline under it. Children can read outer cells through lexical scoping.

**Arc roots** have independent traversal lifecycles and isolated cells, effects, and action graphs. A root can reference another root in its document directly or a root in another document through a named import.

Reference names resolve to the nearest visible nested declaration, then a root in the declaring document, then a visible import. This rule applies to `.state`, `.ref`, `$enter`, `$enterLoop`, and `this.deflection.escaped`. All document roots are visible regardless of declaration order; their cells remain private to their own lexical descendants.

Execution composition uses `$enter(ReferenceName)` for children and roots:

```js
"arc";

import { AdvancedTechniques } from "advanced-techniques";

function CookingTogether() {
  this.displayName = "Cooking Together";

  $enter(ShareRecipe);
  if (ShareRecipe.state == State.COVERED) {
    $enter(AdvancedTechniques);
  }

  function ShareRecipe() {
    $instruct(`Share a simple recipe with ${user}.`);
  }
}
```

`ReferenceName.state` reports the selected traversal's outcome (`COVERED`, `DEFLECTED`, `SKIPPED`, `INTERRUPTED`), or unset before it has an outcome.

Import resolution is two-stage:

1. Resolve the document by source specifier (an opaque string — file path, module name, or registry key, depending on the host environment).
2. Resolve the root inside that document by structural identifier.

The local import binding is only a lexical name inside the importing document.

### Arc references

`Root.ref` reads an Arc root's canonical reference as an ordinary string. The receiver may be any root declared in the current document or a visible named import, including an alias. Nested nodes cannot be `.ref` receivers. Struct fields named `ref` retain ordinary field access.

```javascript
import { Research as FindEvidence } from "research";
function Main() {
  let target = Str();
  target.$set(FindEvidence.ref);
}
```

In this example, `FindEvidence.ref` evaluates to `"arc:research:Research"`. Registration supplies source identity; an alias does not change it.

### Targets

A control-transfer target in Arc is one of:

- `ReferenceName` — the canonical traversal for that node or arc.
- `newcopy(ReferenceName)` — a blank anonymous copy of that node or arc.
- `forgetful(ReferenceName)` — a forced forgetful entry of the canonical node or arc.

A node may not enter itself in any form: `$enter(...)` and `$enterLoop(...)` are rejected at parse time when the target resolves to the enclosing node, whether bare, `forgetful(...)`, or `newcopy(...)`.

`newcopy(ReferenceName)` requests a blank anonymous copy of that node or arc for the current call. The copy starts with fresh cells, action progress, and owned child traversals. This applies recursively to nested child nodes: an ordinary `$enter(Child)` inside the copy enters that copy's own fresh child.

Fresh state follows lexical ownership. References inside a copy retain their declaring scope, including indirect imports and same-document roots. A nested child selects the occurrence under its nearest executing lexical owner. Root references select their canonical Arc traversal. Inside an anonymous copy of `Parent`, `Child.state` therefore reads that copy's ordinary child, while `Parent.state` reads the named canonical Parent.

Anonymous copies are non-addressable:

- They do not participate in `ReferenceName.state`.
- They are not queryable from Arc source.
- They are valid only as direct targets to `$enter(...)` and `$enterLoop(...)`.

For imported arcs, `newcopy(ReferenceName)` creates a blank anonymous copy of the imported arc. This does not reset, replace, or mutate the canonical imported arc managed by the runtime.

If an anonymous copy blocks, the same copy resumes for that call. Once the copy reaches a terminal outcome, a later entry at that action site replaces it with a blank copy.

`forgetful(ReferenceName)` forces a forgetful entry of the canonical traversal for the current call, regardless of the target node's `forgetfulEntry` configuration:

- It preserves canonical identity and therefore still participates in `ReferenceName.state`.
- It preserves cell values and child traversals.
- It clears the prior canonical outcome.
- It forgets resolved actions before the forgetful entry begins.
- It is valid only as a direct target to `$enter(...)` and `$enterLoop(...)`.

The forgetting happens once when the new entry begins. If that entry blocks, its later report resumes the same traversal without forgetting again. Each continuing `$enterLoop(forgetful(...))` iteration begins another forgetful entry of the canonical target.

The following example compares repeated entries of a parent with an owned child:

```js
"arc";

function Main() {
  $enter(newcopy(Parent));
  $enter(newcopy(Parent));
  $enter(forgetful(Parent));
  $enter(forgetful(Parent));

  function Parent() {
    $instruct(`Run the parent.`);
    $enter(Child);

    function Child() {
      $instruct(`Run the child.`);
    }
  }
}
```

Each `newcopy(Parent)` runs both instructions with fresh state throughout the owned subtree. The first `forgetful(Parent)` enters the canonical parent and child and runs both instructions. The second reruns the parent's instruction while its child remains `COVERED`, so `$enter(Child)` immediately returns that outcome. The same distinction applies across `$enterLoop` iterations: `newcopy(Parent)` gives each iteration fresh parent and child state; `forgetful(Parent)` preserves the child's completed traversal.

### Control Transfer

Enter primitives transfer control into another node or arc traversal. The target selects the canonical traversal or a blank anonymous copy, suspends caller progress until that target iteration reaches a terminal outcome or remains unresolved, and optionally wires caller cells through explicit `args` / `returns` channels.

Arc supports three enter forms:

- `$enterLoop(Target, { resolveWhen, args?, returns? })`
- `$enter(Target)`
- `$enter(Target, { args, returns })`

`$enterLoop(...)` is the primitive form. `$enter(...)` is the convenience form layered on top of it.

Form rules:

- `$enterLoop(...)` requires `resolveWhen`.
- `resolveWhen` accepts the same authored forms as instruction `resolveWhen`; see [Instructions](#instructions).
- `$enter(...)` does not expose authored `resolveWhen`. Its resolution depends on the target node state.

#### Execution flow

When entering a node target, the runtime follows this sequence:

1. The runtime prepares the target as described in [Targets](#targets), then by its state:
   - A target without a defined state begins its first entry or continues its pending entry.
   - A canonical target in `COVERED` returns that outcome without running its guard, body, or effects again.
   - A canonical target in `DEFLECTED` or `SKIPPED` begins a new entry: the runtime clears its state, increments its entry count, and reruns the guard. Action progress is retained unless the entry is forgetful.
   - A canonical target in `INTERRUPTED` has its state cleared and continues its existing entry: its decisions, actions, guard progress, descendants, and entry count are retained.
2. The runtime evaluates `this.guard`, if present and required by the target state. With no guard, proceed directly to the body. When the guard completes, its return value determines the next step:
   - No state returned: proceed to the body.
   - `State.SKIPPED`: mark the target skipped and return to the caller without running the body or effects.
   - `State.COVERED`: bypass the body and proceed to coverage effects.
   - `State.DEFLECTED`: bypass the body and consult the target's `this.catchDeflection`.
3. The target runs its action graph while respecting existing action resolutions. Once all reachable actions resolve, the target proceeds to coverage effects.
4. Coverage and uncaught deflection run `this.effects`, if present. The target's terminal state remains unset while effects run, and `this.pendingState` exposes `State.COVERED` or `State.DEFLECTED`. After effects finish, the target takes that state. Skipping and interruption do not run effects.

During that entry, `args` reads from caller-backed cells and `returns.<name>.$set(...)` stages output candidates on the callee traversal.

Guard, body, catch, effects, and loop-condition work can suspend for host input. An accepted report continues the suspended work rather than starting another entry.

#### Deflection and interruption

A deflection or interruption pauses ordinary work and consults the target's `this.catchDeflection` or `this.catchInterruption`, respectively. Deflection can arise from the guard, an instruction's `deflectWhen`, a host request, or an entered child. A guard or instruction policy first yields a required host acknowledgement; deflection handling begins only after the host reports back. Propagation through entered children continues that acknowledged deflection. Interruption can arise from a host request or an entered child.

- If the hook returns `true`, the target catches the event and reconsiders its body decisions while respecting existing action resolutions. An unfinished guard completes before the body resumes. Descendant outcomes remain unchanged; catching does not undo the triggering child's or instruction's deflection.
- If `this.catchDeflection` returns `false` or is absent, the target proceeds to deflected effects. After those effects finish, it becomes `DEFLECTED` and gives its caller its own deflection catch opportunity.
- If `this.catchInterruption` returns `false` or is absent, the target becomes `INTERRUPTED` and gives its caller its own interruption catch opportunity. Catching at an ancestor leaves interrupted descendants marked until reached again.

A new host deflection or interruption during either catch replaces the current event; the abandoned catch's local work is released, while completed external work, cell writes, and descendant states remain.

`State.INTERRUPTED` is an inspectable marker with the same in-node execution behavior as an unset state.

#### Caller continuation

An entry may remain unresolved or reach a callee node state.

- For `$enter(...)`, the action resolves when the callee reaches `COVERED` or `SKIPPED`. If the callee reaches `COVERED`, staged `returns` commit to caller cells. If the callee reaches `SKIPPED` or `DEFLECTED`, is `INTERRUPTED`, or remains unresolved, staged `returns` do not commit.
- For `$enterLoop(...)`, the runtime evaluates `resolveWhen` in the caller context after a covered or skipped iteration. Covered iterations may stage `returns` candidates to the enclosing loop action, but caller cells are updated only if the whole `$enterLoop(...)` action later resolves normally. If the callee becomes `DEFLECTED`, is `INTERRUPTED`, or remains unresolved, the action remains unresolved.
- If `$enterLoop(...)`'s `resolveWhen` returns `false`, the runtime repeats the same target-entry operation. Every iteration follows the ordinary `$enter(...)` target rules: a covered canonical target stays covered, `forgetful(Target)` starts another entry after completion, and `newcopy(Target)` replaces a completed copy. Loop repetition alone resets neither the target's state nor its execution progress or entry count.
- A covered canonical target with a `resolveWhen` that keeps returning `false` loops indefinitely. Repetition does not create a host suspension or force the target to run again.
- A `DEFLECTED` callee has completed its current entry and becomes terminal, but the caller's `$enter` remains unresolved. If the caller catches the deflection and reaches `$enter(newcopy(Child))` again, it creates a fresh copy.
- An `INTERRUPTED` callee has not finished its current entry, and the caller's `$enter` remains unresolved. If the caller catches the interruption and reaches `$enter(newcopy(Child))` again, the same copy resumes where it left off.
- If an event propagates through every caller and escapes the root, an uncaught deflection leaves the root deflected and suspended; an uncaught interruption returns control to the host with pending work retained for later continuation.

#### Args and Returns

A node's `args` and `returns` are its declared input and output [channels](#channels): `args` let it read cells owned by other nodes and `returns` let it write them, in a managed way rather than by the direct lexical access a node has to its own cells.

A node declares each channel as an `args`/`returns` parameter defaulted to an object literal of keys and their types:

```js
function Op(
  args = {
    input: Str(),
    idx: Index(),
  },
  returns = {
    output: Str(),
  },
) {
  this.effects = () => {
    returns.output.$set(args.input);
  };
}
```

A node may declare `args`, `returns`, both, or neither; when both are present `args` precedes `returns`, and no other parameter name is admitted. Every `args` or `returns` channel used by a node must be declared in that node's signature.

Each channel key has a type. A key's type is `Bool()`, `Str()`, `Enum(...)`, `Num()`, `Union(...)`, `Artifact()`, `Dialog.Cursor()`, `Array(elementSpec)`, or `Struct({ ... })`, with no observation config. `Array` accepts the same element specs as a cell array; nested channel arrays remain invalid. `Struct` accepts the same field specs as a struct cell. `Index()` is a non-negative-safe-integer refinement of `Num()`. It declares a channel or serves as a `satisfies` argument, and cannot declare a cell or array element.

`$enter(...)` and `$enterLoop(...)` bind caller cells to the target's keys:

```js
function Parent() {
  let ready = Bool();
  let verdict = Bool();

  $enter(Child, {
    args: { ready },
    returns: { verdict },
  });

  function Child(args = { ready: Bool() }, returns = { verdict: Bool() }) {
    if (args.ready == true) {
      $instruct(`...`);
    }
    this.effects = () => {
      returns.verdict.$set(true);
    };
  }
}
```

Binding rules:

- An `args` binding gives the node a value to read: a caller cell, or the caller's own `args.<key>` (`args: { key: args.other }`).
- A `returns` binding is a caller cell the node writes.
- Each executed entry site resolves its bindings in the current caller context, using shorthand (`{ ready }`) or renamed (`{ input: ready }`) keys.
- The value provider must be assignable to the receiving channel, including scalar type, enum members, and array element types recursively. `Index()` is assignable to `Num()`, while `Num()` is not assignable to `Index()` because an arbitrary number may be fractional, negative, or outside the safe-integer range. For `args`, the caller binding provides the value; for `returns`, the declared return channel provides the value to the caller cell.
- Every bound key must be declared by the target. Within one `returns` map, each caller cell may back at most one key.
- `args` and `returns` must be object literals (no spread, no computed keys).

Channel behavior:

1. Inside the node, `args.<key>` reads the cell bound to that key.
2. `returns.<key>.$set(...)` stages a value; it does not write the caller cell immediately, and it is valid only inside `this.effects`.
3. A caller cell updates when the `$enter`/`$enterLoop` resolves normally; a key the node never sets leaves its caller cell unchanged.
4. A declared key the caller leaves unbound is legal: an unbound `args` key reads as unset, and a write to an unbound `returns` key is discarded at resolution.

## Channels

Channels expose values and operations supplied by an execution context. A node declares its `args` and `returns` channels; Arc supplies built-in channels for dialog, map iterations, and node control handling. Each channel defines its members or value, supported operations, and availability. Cells own persistent state; channels expose information or accept output through the rules of their providing context.

| Channel | Provider and availability | Contract |
| --- | --- | --- |
| `args` | Caller bindings for the entered node. | Reads the node's declared inputs. See [Args and Returns](#args-and-returns). |
| `returns` | The entered node. | Stages declared outputs in `this.effects` for commit on normal entry resolution. See [Args and Returns](#args-and-returns). |
| `span` | The current `$map` or `$filterMap` callback. | Reads `item` and `index`; writes `result` when results are bound. See [Map](#map). |
| `Dialog` | Host-provided conversation context. | Supplies participant references, messages, and cursors. |
| `this.deflection` | `this.catchDeflection` and deflected `this.effects`. | Queries the deflection being finalized. |
| `this.interruption` | `this.catchInterruption`. | Reads the current interruption's `id` and `reason`. |
| `this.pendingState` | `this.effects`. | Reads the outcome being finalized. |

`span`, `this.deflection`, `this.interruption`, and `this.pendingState` are supplied by their enclosing execution context. Their availability follows that context through its supported expressions and nested bodies. References outside the permitted context are rejected during validation; using `this.deflection` during covered effects is a runtime error. Hook declarations remain node configuration assignments such as `this.effects = () => { ... }`.

### Dialog

`Dialog` supplies conversation context and cursor operations.

| Form | Type | Description |
| --- | --- | --- |
| `Dialog.user` | semantic reference | The human interlocutor. |
| `Dialog.self` | semantic reference | The AI companion. |
| `Dialog.lastUserMessage` | `Str()` | The most recent user message. |
| `Dialog.lastTurns(n)` | `Array(Struct({ role: Enum(["self", "user"]), message: Str() }))` | The last `n` visible turns in chronological order, or all visible turns if fewer are available. A count of zero returns `[]`. `n` must be a direct non-negative safe-integer literal. |
| `Dialog.cursor` | `Dialog.Cursor()` | The current scoped dialog cursor. |

`user` and `self` are shorthands for `Dialog.user` and `Dialog.self`. Both forms are semantic references: they are available in semantic template interpolation and are not ordinary value expressions.

`Dialog.cursor` is an opaque value — a position in the scoped dialog. It can be stored only in cells declared with `Dialog.Cursor()`. Any cursor value, whether `Dialog.cursor` or a stored cursor cell, exposes three turn-difference methods:

| Method | Type | Description |
| --- | --- | --- |
| `cursor.userTurnsSince(other)` | `Num()` | Signed visible user turns, `cursor` minus `other`. |
| `cursor.selfTurnsSince(other)` | `Num()` | Signed visible self turns, `cursor` minus `other`. |
| `cursor.totalTurnsSince(other)` | `Num()` | Signed visible user-plus-self turns, `cursor` minus `other`. |

Each method counts turns from `other` up to the receiver, so a later receiver yields a positive count and a `Dialog.cursor` receiver measures up to the present. The receiver and the argument are each `Dialog.cursor` or a stored cursor cell, which makes two stored cursors directly comparable.

A cursor remembers which view it was read from and counts turns only within that view. Two cursors are comparable only when they share a view: comparing across views is an authoring error — it poisons the traversal and the issue reason names both views, rather than computing a meaningless distance.

The host chooses the view. Even within one node, an instruction or observation may read a different conversation. Compare cursors only in scopes that share a view.

```js
let startedAt = Dialog.Cursor();
startedAt.$set(Dialog.cursor);

$instructLoop(`Keep going.`, {
  resolveWhen: () => {
    return (
      /thanks|done/i.test(Dialog.lastUserMessage) ||
      Dialog.cursor.userTurnsSince(startedAt) >= 2
    );
  },
});
```

Cursor values cannot be observed with `$observe()` or `$observeOrAsk()`.

### Deflection

`this.deflection` supplies the current deflection inside `this.catchDeflection` and deflected `this.effects`.

| Form | Type | Description |
| --- | --- | --- |
| `this.deflection.escaped(Target)` | `Bool()` | Whether the pending deflection came up through one of this node's own entries of `Target` (canonical, `forgetful`, or `newcopy`). `Target` is a bare node/import. Available in `this.catchDeflection` and deflected `this.effects`. |

### Interruption

`this.interruption` supplies the host-provided interruption inside `this.catchInterruption`.

| Form | Type | Description |
| --- | --- | --- |
| `this.interruption.id` | `Str()` | Host-defined identifier of the interruption being caught. |
| `this.interruption.reason` | `Str()` | Host-provided explanation, or `""` when omitted. |

### Pending State

`this.pendingState` supplies the outcome being finalized, available only inside `this.effects`.

| Form | Type | Description |
| --- | --- | --- |
| `this.pendingState` | `State.COVERED` or `State.DEFLECTED` | The outcome that will become the current node's terminal state after effects finish. |

## Node Outcome Constants

`State` is a constants namespace for node outcomes, used in `ReferenceName.state` and `this.pendingState` comparisons.

| Property | Description |
| --- | --- |
| `State.COVERED` | All reachable actions and effects completed. |
| `State.DEFLECTED` | Deflection finalization, including effects, completed. Eligible for re-entry. |
| `State.SKIPPED` | The current entry attempt was bypassed by its guard. A later entry may reconsider the guard. |
| `State.INTERRUPTED` | Execution was interrupted. Re-entry resumes the same entry with its progress retained. |

## Authoring Rules of Thumb

- Use JavaScript familiarity for syntax shape, not behavior. Arc looks like JavaScript so functions, blocks, imports, calls, conditions, and template literals are easy to write, but the runtime semantics are the ones in this spec.
- Use `$instruct(...)` or `$instructLoop(...)` for instructions. Bare string and template expression statements are not instruction shorthand.
- `judge(...)`, `$observe(...)`, instructions, and host calls delegate work to the host. `$enter(...)` transfers traversal into another node or arc. They do not execute like ordinary JavaScript function calls.
- Host-module calls request or emit host work. Host-module member references inside template literals are host variables, not calls.
- Hooks are authored as constrained arrow-function bodies. Use only the hook statement and expression forms documented above.
- If JavaScript knowledge suggests a construct that this document does not define, assume it is not valid Arc.

For patterns and anti-patterns that go beyond what is legal — how to write scripts that hold up when the runtime walks them and the host resolves their semantic work — see [arc-authoring-patterns.md](../docs/arc-authoring-patterns.md).

## Examples

A node with child nodes, cells, and branching:

```js
function HeavyMetal() {
  this.displayName = "Heavy Metal";

  let interest = Enum(['cold', 'lukewarm', 'curious', 'enthusiastic'], {
    observing: `how interested is ${user} in heavy metal`,
  });

  // action graph
  $enter(Surface);
  if (interest > 'cold') {
    $enter(Spark);
  }
  if (Spark.state == State.COVERED) {
    $enter(Deeper);
  }

  // child node declarations
  function Surface() {
    this.guidance = "casual mention, don't push";
    $instruct(`Mention that ${self} has been listening to some great heavy metal lately.`);
  }

  function Spark() { ... }
  function Deeper() { ... }
}
```

Semantic routing with `judge()`:

```js
if (judge(`${user} wants to learn something specific`)) {
  $enter(TeachTechnique);
} else if (judge(`${user} is just exploring`)) {
  $enter(CasualExplore);
}
```

A forgetful-entry node — resolved actions are forgotten upon re-entry, so the user is asked about readiness on every entry:

```js
function SeeWine() {
  this.forgetfulEntry = true;

  let ready = Bool({
    observing: `does ${user} have a glass of wine`,
  });

  $observeOrAsk(ready);
  if (ready) {
    $instruct(`
      Tell ${user} to hold their glass up to the light and observe the color.
      Note the difference between the center and the rim.
    `);
  } else {
    $instruct(`Tell ${user} to get one glass and come back later.`);
  }
}
```
