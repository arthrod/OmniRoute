import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  detectCodeComplexity,
  detectDomainSpecificity,
  detectErrorContext,
  detectFileReferences,
  detectMathComplexity,
  detectReasoningDepth,
  getEnhancedSpecificityBreakdown,
  getSpecificityBreakdown,
} from "../../open-sse/services/specificityRules.ts";
import type { RuleInput } from "../../open-sse/services/specificityTypes.ts";

// The specificity detectors run on every routed request, over message text the client
// controls. Their indicator regexes used unbounded greedy bridges ("import\s+.*from",
// "if\s+.+\s+then", "\d+\.\s+") whose cost grows with line length x occurrences, so one
// 1.3 MB single-line document stalled the single-threaded event loop for over a minute
// per request (and several queued requests stalled it indefinitely). These tests pin
// the two halves of the fix, following the ReDoS convention in CLAUDE.md:
//   (a) indicator counts are unchanged on ordinary text,
//   (b) pathological input completes within a hard time budget (tripwire against a
//       future unbounded pattern), and oversized text is sampled instead of scanned.
//
// Every expected value below is derived by hand from the source logic in
// open-sse/services/specificityRules.ts, not recorded from a live run.

const stringMessages = (content: string): RuleInput => ({ messages: [{ content }] });
// Generous for a loaded CI runner. The unbounded patterns needed seconds to minutes.
const BUDGET_MS = 1000;
const SCORING_TEXT_MAX_CHARS = 128 * 1024;

function elapsedMs(run: () => unknown): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

const PROSE =
  "the court held that the defendant argued whereas plaintiff evidence statute liability pursuant the contract provides ";
// ~1.3 MB on a single line: a pasted document, the shape that stalled production.
const size = (unit: string, targetBytes: number): string =>
  unit.repeat(Math.ceil(targetBytes / unit.length));

describe("specificity detectors keep indicator counts on ordinary text", () => {
  test("if/then pairs on separate lines each count", () => {
    // 2 matches -> 2 * 2 + min(5, 1 message) = 5
    assert.equal(detectReasoningDepth(stringMessages("if a then b\nif c then d")), 5);
  });

  test("several 'then' after one 'if' on a line still count once", () => {
    // The bridge is greedy within its window: "if a then b; if c then d" -> 1 match -> 2 + 1 = 3
    assert.equal(detectReasoningDepth(stringMessages("if a then b; if c then d")), 3);
  });

  test("numbered list items count once per item", () => {
    // "1. one", "22. two", "333. three" -> 3 matches -> 2 * 3 + 1 = 7
    assert.equal(detectReasoningDepth(stringMessages("1. one 22. two 333. three")), 7);
  });

  test("a digit followed by a dot without whitespace is not a list item", () => {
    // "1.2.3" has no "digit dot whitespace" -> 0 matches -> 0 + 1 = 1
    assert.equal(detectReasoningDepth(stringMessages("version 1.2.3 release")), 1);
  });

  test("import, SELECT...FROM and template placeholders count as code", () => {
    // 3 language matches, no fences, no inline code -> round(2 * 3) = 6
    assert.equal(
      detectCodeComplexity(
        stringMessages("import fs from 'node:fs'\nSELECT id FROM t\nvalue ${name} here")
      ),
      6
    );
  });

  test("an if/then pair is counted up to the window width apart", () => {
    // "if " + 900 chars + "then x" -> 1 match -> 2 + 1 = 3
    assert.equal(detectReasoningDepth(stringMessages(`if ${"a ".repeat(450)}then x`)), 3);
  });

  test("an if/then pair farther apart than the window is not counted", () => {
    // 2000 chars between "if" and "then" exceeds the 1000-char window -> 0 matches -> 1
    assert.equal(detectReasoningDepth(stringMessages(`if ${"a ".repeat(1000)}then x`)), 1);
  });
});

describe("specificity detectors stay within budget on large client input", () => {
  const textScanningDetectors: Array<[string, (input: RuleInput) => number]> = [
    ["detectCodeComplexity", detectCodeComplexity],
    ["detectMathComplexity", detectMathComplexity],
    ["detectReasoningDepth", detectReasoningDepth],
    ["detectDomainSpecificity", detectDomainSpecificity],
    ["detectFileReferences", detectFileReferences],
    ["detectErrorContext", detectErrorContext],
  ];
  const breakdowns: Array<[string, (input: RuleInput) => unknown]> = [
    ["getSpecificityBreakdown", getSpecificityBreakdown],
    ["getEnhancedSpecificityBreakdown", getEnhancedSpecificityBreakdown],
  ];
  const pathological: Array<[string, string]> = [
    ["legal prose, 'if' without 'then', one line", size(`${PROSE}if `, 1_300_000)],
    ["'import' without 'from', one line", size(`${PROSE}import `, 1_000_000)],
    ["'select' without 'from', one line", size(`${PROSE}select `, 1_000_000)],
    ["'${' without '}', one line", size(`${PROSE}\${`, 1_000_000)],
    ["100k-digit run", `${"x ".repeat(450_000)}${"7".repeat(100_000)}`],
    ["'if' followed by indentation runs, one line", ("if" + " ".repeat(400) + "x ").repeat(2_500)],
    [
      "legal prose with newlines, 'if' without 'then'",
      size(`${PROSE}if `, 1_300_000).replace(/liability /g, "liability\n"),
    ],
  ];

  for (const [label, content] of pathological) {
    test(`${label}: every detector and breakdown finishes within ${BUDGET_MS}ms`, () => {
      const input = stringMessages(content);
      for (const [name, detector] of [...textScanningDetectors, ...breakdowns]) {
        const elapsed = elapsedMs(() => detector(input));
        assert.ok(
          elapsed < BUDGET_MS,
          `${name} took ${Math.round(elapsed)}ms on ${content.length} chars`
        );
      }
    });
  }
});

describe("specificity detectors sample oversized text", () => {
  // "pursuant" alone gives the legal domain a score of 2.
  const filler = "plain words go here ";
  const headChars = 96 * 1024;
  const tailChars = 32 * 1024;
  const padded = (chars: number): string =>
    filler.repeat(Math.floor(chars / filler.length)) + "x".repeat(chars % filler.length);

  test("a term at the end of a text exactly at the cap is still seen", () => {
    const content = `${padded(SCORING_TEXT_MAX_CHARS - 9)} pursuant`;
    assert.equal(content.length, SCORING_TEXT_MAX_CHARS);
    assert.equal(detectDomainSpecificity(stringMessages(content)), 2);
  });

  test("a term in the head of an oversized text is seen", () => {
    const content = `pursuant ${filler.repeat(10_000)}`;
    assert.ok(content.length > SCORING_TEXT_MAX_CHARS);
    assert.equal(detectDomainSpecificity(stringMessages(content)), 2);
  });

  test("a term in the tail of an oversized text is seen", () => {
    const content = `${filler.repeat(10_000)} pursuant`;
    assert.equal(detectDomainSpecificity(stringMessages(content)), 2);
  });

  test("a term in the dropped middle of an oversized text is not seen", () => {
    // Term at offset ~118k: past the 96k head, and ~53k before the end (outside the 32k tail).
    const content = `${filler.repeat(5_900)} pursuant ${filler.repeat(2_654)}`;
    assert.ok(content.indexOf("pursuant") > headChars);
    assert.ok(content.length - content.indexOf("pursuant") > tailChars);
    assert.equal(detectDomainSpecificity(stringMessages(content)), 0);
  });

  test("the head and tail samples are not joined into a false match", () => {
    // Head ends in "pur", one dropped char, tail starts with "suant".
    const content = `${padded(headChars - 3)}purqsuant${padded(tailChars - 5)}`;
    assert.equal(content.length, SCORING_TEXT_MAX_CHARS + 1);
    assert.equal(detectDomainSpecificity(stringMessages(content)), 0);
  });
});
