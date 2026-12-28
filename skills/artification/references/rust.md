# Rust Style

The repo's own rules, rustfmt and clippy win over this page. The reader scans the shape of code, so:

- **Blank lines:** one after a `let` group and before every `if`, `for`, `while` and `match`, and before the returned value or `return`, unless it opens its block. rustfmt adds none.
- **Exit:** return a struct literal or a call directly: clippy refuses a `let` that only names it.
- **Guards:** exit early in the shortest form: `?` when the line does not wrap, else `let Some(x) = y else { return false };`. rustfmt decides whether a guard takes one line or three.
- **Conditions:** more than 3 operands → a named `let` (`is_shippable`).
- **Calls and groups:** name a call or an `(a || b)` group before the `if` that uses it, except a plain check such as `is_empty()` and the call that an `if let` or `while let` takes apart. A call that may run only after another check gets its own guard.
- **Inside-out:** no nested `if` or `match` as a value, no method on a parenthesized expression (ranges and derefs are fine), no chain of more than 4 steps, no closure body longer than one short expression, no struct field that holds a struct literal, a chain or an `if`. Name it, or make it a function.
- **`match`:** no `_` arm over your own enum, so that a new variant fails to compile.
- **Conversions:** `From` or `try_from`, not `as`. `as` only where std has neither, such as `usize` or a 64-bit integer to a float, `f64` to `f32` or float to integer, and in a `const`.
- **Comments:** only what code can't say: an invariant, `// SAFETY:`, a bug link, the reason of an `allow`, the contract of a `pub` item.
- **Visibility:** the narrowest that compiles: private, `pub(super)`, `pub(crate)`, then `pub` for other crates.
- **`use`:** std, other crates, then `crate` and `super`; a blank line between groups, sorted inside.
- **Dead conditions:** don't test what the type already guarantees.
- **Test-only code:** under `#[cfg(test)]` or in `tests/`, never in a module that ships.
- **Constants and types:** those that two or more modules use sit in a module without behavior. A type with private fields stays with its `impl`.
- **Imports between modules:** one way, no cycles. The compiler accepts a cycle, so check it yourself.
- **Size:** one responsibility per file, named for it. Without caps of the repo: 150 lines of source, 300 of tests (blank and comment lines not counted), 50 per function, 4 parameters.
- **Tests:** unit tests next to their module, in a file of their own (`#[cfg(test)] mod tests;`); `tests/` is for end-to-end tests.
