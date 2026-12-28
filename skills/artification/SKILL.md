---
name: artification
description: Applies the user's house style (function-body shape, types, imports, naming, utils placement, module size and depth, feature-module layers with NGXS, spec structure). Use when writing, refactoring, reviewing, or testing TypeScript or Angular; its shape and structure rules also apply to C#, Lua, and JS, and Rust has a guide of its own, references/rust.md.
---

# Artification

## Who and Why

Angular and TypeScript engineer, author of the `lint-suite` ESLint plugin.

Engineer has dyslexia and ADHD and reads code by scanning its shape, not word by word. Every rule here makes structure visible at a glance:

- Types expose architecture, so ownership and nesting are readable before the logic is.
- A blank line before `return` marks every exit point.
- A one-line guard keeps an early exit on the same row as its condition.
- A condition with more than 3 operands gets a name, so the `if` reads as a sentence.
- A call, a parenthesized group, or a spread expression gets a name before it is used, so deciding is separate from doing.
- A ternary branch, a chain receiver, a callback body, and a wrapped arrow body each get a name, so no expression has to be read inside-out.
- A nested object, array of objects, or call chain inside an object literal gets a name, so the literal is a list of names.
- No `as` casts. A cast hides a typing gap; a predicate or a corrected type closes it.
- No useless comments. A comment restating the code or narrating a choice is deleted; a comment that carries a fact the code cannot (external bug link, directive reason, invariant) stays.
- Every function states its return type and every class member its accessibility, so a signature is read without opening the body.
- Imports are grouped and alphabetical with `import type` on its own line, so the dependency list is scanned, not searched.
- A condition the compiler proves constant is deleted or the type is fixed, so no check lies about the data.
- Only erasable TypeScript syntax, so the source runs under Node without a build.
- A returned object gets a name, so the function's output is one word, not a literal.
- Every test-only file sits under the owning feature's `test/` folder, so `common/` and `utils/` hold only what ships.
- `common/` and `.const.ts` hold constants and types only (plus method-free exception classes in `common/`); every function, even a one-line predicate, lives in `utils/`, so the path alone says whether a symbol is data or behavior.
- Every feature module uses the same layer names and imports flow one way (`feature → ui / domain-logic`, `domain-logic → data-access → utils → common`), so a file's path says what it may touch.
- One shape per file kind, so no file has to be re-learned.

Consistency beats local convention. A rule applied only sometimes is worse than no rule.

## Other languages (C#, Lua, JS)

Rust: read `references/rust.md` alone, and skip the rest of this file.

The rules above serve scanning by shape, not TypeScript, so they apply in the other languages through their idioms:

- Carry over: blank line before return, one-line guards, named conditions, calls, and returned values, no useless comments, explicit return types and visibility where the language has them, grouped sorted imports, no dead conditions, checked conversions over casts that hide a typing gap (`TryParse`, pattern matching), constants and types apart from behavior, feature folders with one-way layer imports, test-only files under the feature's test folder, module size and depth, one shape per file kind, and the spec tree from `references/spec-style.md` (FEATURE / GIVEN / WHEN / THEN, one outcome per case) wherever the test framework nests blocks (JS `node:test` or vitest, Lua busted).
- Map the layout to the language's unit: C# namespaces and projects, Lua modules and folders.
- Skip what only TypeScript or Angular has: erasable syntax, `import type`, decorators, NGXS, `TestBed`.
- The language's formatter and linter (dotnet format and analyzers, StyLua and luacheck) win where they disagree with a rule here.

## Overview

Apply the engineer's rules consistently. Existing conventions, minimal-diff pressure, and deadlines do not override them; only an explicit user override in the current request does.

Read every reference matching the work:

| Work                                                                                                                                                                                                                                                                             | Required reference                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Any Rust file                                                                                                                                                                                                                                                                    | `references/rust.md` alone                                                       |
| Types, object shapes, properties, or arrays                                                                                                                                                                                                                                      | `references/typescript-style.md`                                                 |
| Function bodies: returns, guard clauses, condition size, calls or groups in conditions, spreads, ternaries, chains, callbacks, arrow bodies, nested object values, casts, comments, returned objects                                                                             | `references/typescript-style.md`                                                 |
| Imports, return types, derived types, class members, naming, blank lines, dead conditions, switches, erasable syntax                                                                                                                                                             | `references/typescript-style.md`                                                 |
| Functions, helper extraction, utility placement, or purity                                                                                                                                                                                                                       | `references/utility-style.md`                                                    |
| New module or feature; writing or placing a smart or presentational component, guard, service, state facade, NGXS state, API client, DB query, handler, provider, or token; Angular decorators (`@Service`, `@Injectable`, `input()`); any import between layers; any `index.ts` | `references/feature-modules.md`                                                  |
| Any source `.ts` file over 150 lines (spec over 300), or splitting a module                                                                                                                                                                                                      | `references/module-size.md`                                                      |
| A root barrel export, an `InjectionToken` or port, code shared across feature modules, or refactoring for testability                                                                                                                                                            | `references/module-depth.md`                                                     |
| Architecture review or a scan for deepening refactors                                                                                                                                                                                                                            | `references/architecture-scan.md`, after `references/module-depth.md`            |
| Specs, stubs, mocks, fixtures, spec utils, `test/` folders, or any test-only file                                                                                                                                                                                                | `references/unit-testing.md`                                                     |
| Spec contents: `describe` / `it` tree, case naming, branch coverage, Angular `TestBed` setup                                                                                                                                                                                     | `references/spec-style.md`                                                       |
| Any new behavior or bug fix, before production code                                                                                                                                                                                                                              | `test-driven-development` skill (cycle), then `references/spec-style.md` (shape) |

## When to Use

- Writing new TypeScript code
- Refactoring TypeScript modules
- Adding or moving exported or cross-file types
- Changing object, nested configuration, or array contracts
- Writing any function body with a `return`, an `if` condition, or a returned object literal
- Creating a feature module or deciding which layer a file belongs to
- Adding an API client, DB query, store, state, service, handler, or component
- Extracting pure, deterministic, or independently testable functions
- Creating or reorganizing `utils/` folders and `.util.ts` files
- Finishing any change that leaves a source `.ts` file over 150 lines, or a spec over 300
- Writing or reorganizing specs, stubs, mocks, fixtures, spec utils, or `test/` folders
- Writing any `describe` / `it` block, choosing cases for a branch, or setting up `TestBed`
- Adding or splitting a module, which needs a sibling `<module>.spec.ts`
- Reviewing architecture or looking for deepening refactors

Keep growing rules and examples in `references/`, not this file.

