# Writing good tests

Read this when writing or changing a test, adding a mock, or adding a test helper.

A test exists to catch a specific break. Every test names the break it catches and exercises the real thing.

## Name the break

Before the test body, name the production change that should make it fail, and whether that change is a bug or a decision. A test earns its place by catching a wrong branch, a missing side effect, a wrong argument, a boundary case or a broken contract.

Derive expectations without the code under test. Use literals and hand-checked fixtures; table-driven tests with literal expected values are the preferred shape. An expectation computed by the code under test passes no matter what that code does.

```typescript
// Mirror assertion: the same builder computes both sides, always true
const expected = buildSearchQuery({ tag: 'urgent' });
expect(buildSearchQuery({ tag: 'urgent' })).toBe(expected);

// Hand-derived literal
expect(buildSearchQuery({ tag: 'urgent' })).toBe('tag:"urgent"');
```

No change detectors. If only intentional decisions can fail a test (a constant's value, a private structure), it fires on redesign and sleeps through bugs. Test the behavior that depends on the decision: not `expect(MAX_RETRIES).toBe(5)`, but "a failing call is retried 5 times and the 6th attempt never happens". Exception: when a spec quotes an exact string or message, that text is the requirement, so assert it exactly.

Behavior, not source text. Grepping a script or config for a line proves only that the source is the source. Run it with controlled input and assert outputs, side effects and exit codes.

Your code, not the framework. Test the contract your code makes at its boundaries: the route you register, the query you emit, the payload you produce. Constructors, getters, constants and trivial forwarding earn a test only when they validate, normalize, default, derive, enforce or cause side effects; otherwise assert the first consumer-visible result that depends on them.

## Exercise the real thing

A mock earns no assertions. An assertion on a mock passes when the mock is present and fails when it is absent; it says nothing about the component. Assert the real component's behavior, or unmock it.

```typescript
// Real behavior
expect(screen.getByRole('navigation')).toBeInTheDocument();

// Mock existence
expect(screen.getByTestId('sidebar-mock')).toBeInTheDocument();
```

- Mock at the right level. Learn every side effect of the real method before replacing it. Mock the slow or external operation and keep real whatever the test depends on. When unsure, run the test against the real implementation first and observe what has to happen.
- Make doubles specific. When arguments, call counts or ordering are part of the contract, assert them. Give each branch (success, error, malformed) its own fixture or spy so the wrong branch cannot satisfy the expectation.
- Mirror real data completely. A mock carries every documented field of the real structure, not only the ones the test reads.
- Production classes carry production methods only. Cleanup that only tests use lives in test utilities.
- Prefer real components over complex mocks. When mock setup outgrows the test logic, switch to an integration test with real components.

## The mutation check

Before finishing, mentally mutate the production code. At least one test should fail for each realistic mutation:

- wrong constant or argument
- wrong branch handler
- missing state change or side effect
- empty or default return
- missing validation for zero, empty, null, unauthorized or malformed input

A mutation nothing catches means the behavior is unprotected or the test is tautological.

## Warning signs

- Setup and assertion share the same object, guaranteeing equality
- The test fails only through a crash or a missing selector
- The test fails on every intentional change and never on accidental breakage
- Expected values hide behind loops, builders or helpers
- The test checks source text, or that a removed symbol stays removed
- The test exists for coverage and checks no outcome
- An assertion targets a `*-mock` id, or fails when the mock is removed
- A method is called only from test files
- Mock setup is more than half the test

Adapted from https://github.com/obra/superpowers (MIT) and modified for Kaizen. Notice: `THIRD-PARTY-NOTICES.md` in the Kaizen repo.
