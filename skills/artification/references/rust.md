# Rust Style

The repo's own rules, rustfmt and clippy win over this page. The reader scans the shape of code, so:

- **Exit:** a blank line before the returned value or `return`, unless it opens its block. Return a struct literal or a call directly: clippy refuses a `let` that only names it.
- **Guards:** exit early in the shortest form: `?`, else `let Some(x) = y else { return false };` on one line. rustfmt opens `if x { return; }` over three lines; leave it so.
- **Conditions:** more than 3 operands → a named `let` (`is_shippable`).
- **Calls and groups:** name a call or an `(a || b)` group before the `if` that uses it. A call that may run only after another check gets its own guard.
- **Inside-out:** no nested `if` or `match` as a value, no method on a parenthesized expression, no wrapped chain without named steps, no closure body longer than one short expression. Name it, or make it a function.
- **Conversions:** `From` or `try_from`, not `as`. `as` only where std has neither (`usize` to `f64`, float to integer).
- **Comments:** only what code can't say: an invariant, `// SAFETY:`, a bug link, the reason of an `allow`, the contract of a `pub` item.
- **Visibility:** the narrowest that compiles: private, `pub(super)`, `pub(crate)`, then `pub` for other crates.
- **`use`:** std, other crates, then `crate` and `super`; a blank line between groups, sorted inside.
- **Dead conditions:** don't test what the type already guarantees.
- **Test-only code:** under `#[cfg(test)]` or in `tests/`, never in a module that ships.
- **Constants and types:** shared ones sit in a module without behavior. A type with private fields stays with its `impl`.
- **Imports between modules:** one way, no cycles. The compiler accepts a cycle, so check it yourself.
- **Size:** one responsibility per file, named for it. Without caps of the repo: 150 lines of source, 300 of tests (blank and comment lines not counted), 50 per function, 4 parameters.
- **Tests:** unit tests next to their module, in a file of their own (`#[cfg(test)] mod tests;`); `tests/` is for end-to-end tests.
