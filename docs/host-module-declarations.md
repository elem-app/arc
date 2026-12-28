# Host Module Declarations

A host module declaration defines the operations available to Arc, their accepted arguments, and their returned values. `hmd` provides the declaration notation. Declarations are registered with `Runtime`; operation implementations are connected through the host’s dispatch mechanism.

## Module declaration and registration

`hmd.define()` accepts a plain object whose properties form a recursive tree of operations and namespaces. The same rule applies to every property, at every depth:

- A function declares an operation. Its parameter markers describe the arguments the operation accepts, and its returned marker describes the operation's returned value.
- A plain object declares a namespace. Its properties declare further operations or namespaces using the same rule.

Property names form the path to each operation. Namespaces group operations and are not callable themselves.

```js
import { hmd } from "arc/host-utils";
import { Runtime } from "arc/runtime";

const storeModule = hmd.define({
  lookup: (name = hmd.Str()) => hmd.Artifact(),
  archive: (artifact = hmd.Artifact()) => {},
  home: {
    rebuild: (force = hmd.Bool()) => hmd.Bool(),
    cache: {
      clear: () => {},
    },
  },
});

const runtime = new Runtime({
  hostModules: new Map([["store", storeModule]]),
});
```

The name `store` lets an Arc script import this module with `import Store from "host:store"`. The declaration exposes `Store.lookup(...)`, `Store.$archive(...)`, `Store.home.rebuild(...)`, and `Store.home.cache.$clear()`. The `$` prefix marks an action call in Arc source; it is not part of the declared operation name.

A plain object in this declaration tree defines a namespace. An object argument is declared separately with `hmd.Struct({...})` inside an operation's parameter declaration. Its fields describe argument data rather than further operations.

In `lookup`, `name = hmd.Str()` declares the string argument Arc supplies to the host. The returned `hmd.Artifact()` marker declares the value the host returns when Arc uses the result of `lookup`. The empty body of `archive` declares an operation with no returned value.

Declaration functions describe operations whose implementations are supplied separately. `hmd.define()` runs each declaration function synchronously once. These functions contain declaration markers; marker calls are valid only within an operation declaration. The JavaScript default-parameter syntax specifies argument requirements, not default argument values.

Arc passes arguments by position. Parameter names such as `name` and `artifact` serve as descriptive labels in the declaration; callers do not use them as named arguments.

## Arguments and returned values

Arguments can combine arrays, tuples and structs recursively.

An operation’s returned value can be declared with `hmd.Bool()`, `hmd.Str()`, `hmd.Enum(...)`, `hmd.Num()`, `hmd.Union(...)`, `hmd.Index()`, `hmd.Artifact()`, or `hmd.Dialog.Cursor()`.

An operation can also return a `hmd.Struct({...})` record, or a one-level array of booleans, strings, Enum members, finite numbers, unions, artifacts, or struct records. A returned struct's fields use `Bool`, `Str`, `Enum`, `Num`, `Artifact`, `Union`, a nested `Struct`, or a one-level array of any of these, and none is `Omittable`. For example:

```js
const storeModule = hmd.define({
  related: (artifact = hmd.Artifact()) => hmd.Array(hmd.Artifact()),
  contacts: () => hmd.Array(hmd.Struct({ name: hmd.Str(), age: hmd.Num() })),
});
```

`Tuple` and `SemanticText` describe arguments only.

An Arc caller can use an operation's returned value in an expression, such as `Store.lookup("notes")`. To call an operation as an action, the caller adds `$`, as in `Store.$archive(artifact)`. An action call waits for completion and discards any returned value. An operation with no returned value can only be called as an action. Declared operation names omit `$`, including names of operations that return no value.

## Value markers

| Marker | Values it accepts |
| --- | --- |
| `hmd.Bool()` | A boolean. |
| `hmd.Str()` | A plain string. |
| `hmd.Enum(["a", "b"])` | One of the listed strings. The list must be nonempty and contain no duplicates. |
| `hmd.Num()` | A finite number. |
| `hmd.Union([markerA, markerB, ...])` | A scalar admitted by at least one member. Members are Bool, Str, Enum, or Num markers; at least two are required. |
| `hmd.Index()` | A non-negative safe integer. |
| `hmd.Artifact()` | An artifact. |
| `hmd.Dialog.Cursor()` | A dialog cursor. |
| `hmd.ArcRef()` | A direct Arc root reference such as `ResearchCompany.ref`. Only a required positional parameter can use this marker. |
| `hmd.ArgsOf(target)` | A complete record of the target root's argument channels. |
| `hmd.ReturnsOf(target)` | A complete record of the target root's return channels. |
| `hmd.Array(marker)` | An array in which every element satisfies the given marker. |
| `hmd.Tuple([markerA, markerB])` | An array with exactly the listed positions, each satisfying its corresponding marker. |
| `hmd.Struct({ field: marker })` | An object with the declared fields, each satisfying its corresponding marker. |
| `hmd.SemanticText()` | Semantic text. |

## Records from an Arc root

The caller selects a local or imported root with `Root.ref`. The host receives its canonical ArcRef string. The dependent type expressions `hmd.ArgsOf(target)` and `hmd.ReturnsOf(target)` can appear wherever a struct is allowed in a host parameter spec or host return spec.

Suppose a `Fixtures` module looks up a saved result by Arc root and argument record.

```js
const fixturesModule = hmd.define({
  lookup: (target = hmd.ArcRef(), input = hmd.ArgsOf(target)) =>
    hmd.ReturnsOf(target),
});
```

If `ResearchCompany` declares `args = { company: Str(), market: Str() }` and `returns = { summary: Str(), confidence: Num() }`, the call `Fixtures.lookup(ResearchCompany.ref, { company: "Apple", market: "US" })` returns a record such as `{ summary: "Apple US", confidence: 0.8 }`.

During `hmd.define`, JavaScript evaluates parameter defaults from left to right. A parameter can refer to an earlier `hmd.ArcRef()` marker in the same operation. The return spec can refer to any of the operation’s ArcRef parameters.

Each record includes every channel in the selected namespace, so every channel must have a valid struct field name and type. For example, `Index` and `Dialog.Cursor` channels cannot be struct fields. An empty namespace yields `Struct({})`. Arc checks the record during `Runtime.add()` for a local root or during `Runtime.init()` when an imported root binds. If a channel cannot form a field, `HOST_CHANNEL_PROJECTION` identifies the operation, root, namespace and field.

### Normalized operation

In the `HostOperationSpec` for `lookup`, the first parameter is an `ArcRefSpec` (`{ type: "arcRef" }`). The second parameter is `{ type: "argsOf", parameter: 0 }` and the return spec is `{ type: "returnsOf", parameter: 0 }`. In both expressions, `parameter` is the zero-based index of `target`.

`HostParameterSpec` and `ChannelSpec` describe concrete specs by default. `HostOperationSpec` supplies `ArgsOfSpec | ReturnsOfSpec` as their type argument to allow dependent type expressions in declarations.

## Scalar alternatives with union

`hmd.Union` declares a union with an ordered list of scalar member specs. It works for arguments, returned values, and scalar positions inside their containers:

```js
const preferencesModule = hmd.define({
  choose: (hour = hmd.Union([hmd.Num(), hmd.Enum(["no_preference"])])) =>
    hmd.Union([hmd.Num(), hmd.Enum(["no_preference"])]),
});
```

The caller supplies a number or the explicit string `"no_preference"`; the host returns either ordinary value. Overlap and repeated alternatives are valid, and declaration order is preserved. Members form one flat list: nested unions, Index, containers, and other markers are rejected. `hmd.Omittable(hmd.Union(...))` separately permits absence of an argument or field.

## Omittable arguments and fields

`hmd.Omittable(marker)` allows an argument or struct field to be absent. Omitted arguments and fields remain absent; the host implementation determines any defaults. Supplied values must satisfy the wrapped marker; unset and null values are invalid.

For example, an operation can declare an omittable second argument:

```js
const storeModule = hmd.define({
  lookup: (name = hmd.Str(), limit = hmd.Omittable(hmd.Num())) =>
    hmd.Artifact(),
});
```

Arc callers may write `Store.lookup("x")` or `Store.lookup("x", 10)`.

Required arguments precede omittable arguments. A caller can omit any trailing portion of the omittable arguments. An operation can make all its arguments omittable if none is an ArcRef. Named struct fields can be omittable in any order.

`Omittable` can wrap any value marker except `ArcRef`. It applies only to operation parameters and struct fields. Wrapping array elements, tuple positions, another `Omittable`, or an operation's returned value is invalid.

## Object arguments with struct

`hmd.Struct({...})` declares the fields an object argument accepts:

```js
const recordsModule = hmd.define({
  record: (
    entry = hmd.Struct({
      title: hmd.Str(),
      limit: hmd.Omittable(hmd.Num()),
    }),
  ) => {},
});
```

Arc callers must supply `title`. They may omit `limit`; when supplied, it must be a finite number. Additional fields are rejected. These are both valid arguments:

```js
{ title: "Review" }
{ title: "Review", limit: 3 }
```

Field order is irrelevant. `hmd.Struct({})` accepts an empty object; a struct whose fields are all omittable also accepts an empty object.

An omittable field can contain a nested struct:

```js
const recordsModule = hmd.define({
  record: (
    entry = hmd.Struct({
      title: hmd.Str(),
      tags: hmd.Array(hmd.Str()),
      context: hmd.Omittable(
        hmd.Struct({
          instruction: hmd.SemanticText(),
          attachment: hmd.Omittable(hmd.Artifact()),
        }),
      ),
    }),
  ) => {},
});
```

Here, the caller may omit `context` entirely. When it supplies `context`, it must include `instruction` and may omit `attachment`.

An `Array(Struct(...))` cell, channel or field can supply a whole array of records. Arc applies the same field checks to every row, including records in arrays nested inside another struct. An absent omittable field stays absent.

Field names must be nonempty, cannot begin with `$`, and cannot be `__proto__`, `prototype`, `constructor`, or `isUnset`.

## Declaration errors and call validation

`hmd.define()` rejects invalid declarations. Namespace and struct field declaration objects must be plain objects, including objects with a null prototype. Their properties must be own enumerable data properties. Accessors, symbol properties, non-enumerable properties, custom prototypes, and cycles are invalid. Namespace and operation names must be nonempty and cannot begin with `$`.

Operations must be synchronous functions that declare arguments and returned values through HMD markers. Async functions, Promise-returning declarations, invalid Enum lists, and unsupported uses of markers are rejected.

JavaScript overwrites duplicate keys in declaration objects before `hmd.define()` receives them. The declaration utility therefore cannot detect overwritten entries.

Arc checks calls against registered declarations. During script registration, it rejects unknown operations, incorrect argument counts, and argument mismatches that can be established at that stage. Before emitting a call to the host, Arc checks the actual supplied arguments, including every nested field and array element. An invalid argument prevents the call from being emitted; diagnostics identify the failing field or element.

When Arc uses an operation’s returned value, it checks that value against the declaration before allowing the script to continue with it. The call and completion-report APIs are described in [Host Calls in the runtime API](../specs/arc-runtime-api.md#host-calls).
