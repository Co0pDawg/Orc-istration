---
id: design-principles
title: Design principles
kind: general
detect: []
requires: []
reviewed: 2026-11-22
sources:
  - https://learn.microsoft.com/en-us/dotnet/architecture/modern-web-apps-azure/architectural-principles
  - https://learn.microsoft.com/en-us/dotnet/core/extensions/dependency-injection-guidelines
  - https://google.github.io/eng-practices/review/reviewer/looking-for.html
  - https://go.dev/wiki/CodeReviewComments
  - https://google.github.io/styleguide/go/decisions.html
  - https://google.github.io/styleguide/go/guide.html
  - https://peps.python.org/pep-0020/
  - https://learn.microsoft.com/en-us/dotnet/csharp/fundamentals/coding-style/coding-conventions
  - https://rust-lang.github.io/api-guidelines/future-proofing.html
  - https://google.github.io/styleguide/cppguide.html
  - https://go.dev/blog/supply-chain
---

# Design principles

SOLID, DRY, KISS and YAGNI, stated as checks a reviewer can apply to a diff in any language. Where a stack section in this file states a more specific rule, the stack rule wins.

## Responsibilities and boundaries
- Give each class or module one responsibility and so one reason to change; split it when a diff changes it for two unrelated reasons (SOLID: S, single responsibility). [1]
- Keep different kinds of work, such as business rules, data access and presentation, in separate units instead of one function (separation of concerns). [1]
- Keep a type's internal state private, and change it only through members that keep its invariants true (encapsulation). [1][9]
- Make a field or setter public only when every value a caller could write is valid; otherwise expose a method that checks the value. [9]
- Do not add mutable global state; pass the state to the code that needs it. [1]
- Read a unit that needs many collaborators as a sign of too many responsibilities, and split it when those collaborators serve unrelated work. [2]
- Use inheritance only for a true is-a relationship (the concern behind SOLID: L), and prefer composition to reuse behaviour. [10]

## Duplication and abstraction
- Give each piece of knowledge, such as a business rule, calculation or status mapping, one authoritative home, and call it instead of writing a second copy (DRY). [1]
- Merge two blocks only when they encode the same knowledge and must change together; leave code that repeats only by coincidence as it is. [1]
- Prefer a little duplication to a shared abstraction that couples callers with different needs; the wrong abstraction costs more than the copy. [1]
- Do not create an interface, abstract base class or factory while it would have only one implementation; add it when a second one exists, counting a test double the tests use (YAGNI). [3][4][5]
- Declare an interface in the module that consumes it, not beside its implementation. [4][5]
- Keep interfaces small, holding only the members their consumer calls (the concern behind SOLID: I). [5]
- Do not wrap a client or service in a new interface on its own side just to make it look abstract or to mock it; when a test needs a seam, let the consuming code declare a small interface of the calls it makes. [4][5]
- Do not make code more generic, configurable or extensible than the problem known today requires (YAGNI). [3]
- Leave out functionality no current requirement asks for, and ask whether now is the time to add it. [3]

## Dependencies
- Have a class or function take the collaborators it needs explicitly, through its constructor or parameters, instead of reaching for hidden ones. [1]
- Do not construct a service the unit depends on, such as a repository, client or clock, inside that unit; receive it instead. [2]
- Do not fetch services at run time through a service locator or static access. [2]
- Add an abstraction for a dependency only at a real boundary, such as storage, the network or an external service, and only when a second implementation exists now; a test double the tests actually use counts as one. Otherwise depend on the concrete type, and never add one interface per class (SOLID: D, dependency inversion). [1][5]
- Where such a boundary abstraction exists, declare it in the code that consumes it, keep the business rules depending on it rather than on infrastructure details, and let the infrastructure implement it. [1][5]
- Weigh a new third-party package against a few lines of local code, and prefer the small copy when the package adds little. [11]

## Simplicity
- Choose the simplest design that meets the requirement; code a reader cannot understand quickly is too complex (KISS). [3][7]
- Do not add a layer, wrapper or indirection that every caller passes straight through. [6]
- Write code that is easy to read rather than quick to write. [6][7]
- Prefer plain, explicit code to clever constructs, and make behaviour visible at the call site instead of implicit. [6][7]
- Replace convoluted logic, such as nested ternaries or deep nesting, with explicit branches or a well-named helper. [8]
- Rework a design that is hard to explain before merging it. [7]

## Review checklist
- [ ] Each changed class or module still has one reason to change, and no function mixes unrelated kinds of work.
- [ ] No rule, calculation or mapping is re-implemented where the codebase already has one.
- [ ] Code merged into a shared helper encodes the same knowledge; look-alike code with different rules stays separate.
- [ ] Each new interface or abstract base class sits at a real boundary, has a second implementation now (a test double the tests use counts), is small and is declared by the code that consumes it; otherwise the code depends on the concrete type.
- [ ] Nothing is more generic or configurable than the current requirement needs, and no unrequested feature is added.
- [ ] Dependencies arrive through constructors or parameters, with no service locator, static service access or new mutable global state.
- [ ] Internal state is private, and no public field or setter can break an invariant.
- [ ] Inheritance is used only for is-a relationships.
- [ ] No pass-through layer, nested ternary or clever construct stands where plain code would do.
- [ ] A new third-party package earns its place over a few lines of local code.
