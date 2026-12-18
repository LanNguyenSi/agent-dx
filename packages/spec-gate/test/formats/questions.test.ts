import { describe, expect, it } from "vitest";
import {
  MAX_QUESTION_OPTIONS,
  parseQuestions,
  validateQuestions,
} from "../../src/formats/index.js";

const question = (over: Record<string, unknown> = {}) => ({
  id: "QN-1",
  target: "AC-1",
  class: "divergence",
  blocking: true,
  question: "q?",
  options: [
    { label: "a", consequence: "ca" },
    { label: "b", consequence: "cb" },
  ],
  ...over,
});

const answer = (over: Record<string, unknown> = {}) => ({
  question: "QN-1",
  answer: "a",
  channel: "file",
  author: "alice",
  time: "2000-01-31T12:00:00Z",
  ...over,
});

function codes(doc: unknown): string[] {
  const r = validateQuestions(doc);
  return r.ok ? [] : r.errors.map((e) => `${e.code} @ ${e.path}`);
}

describe("questions.json", () => {
  it("allows at most four options", () => {
    expect(MAX_QUESTION_OPTIONS).toBe(4);
    const opts = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        label: `o${i}`,
        consequence: "c",
      }));
    for (const n of [0, 1, 4]) {
      expect(
        codes({ questions: [question({ options: opts(n) })] }),
        String(n),
      ).toEqual([]);
    }
    expect(codes({ questions: [question({ options: opts(5) })] })).toEqual([
      "invalid-value @ QN-1.options",
    ]);
  });

  it("rejects options that are not a list", () => {
    for (const options of ["a", {}, null, 3]) {
      expect(
        codes({ questions: [question({ options })] }),
        String(options),
      ).toEqual(["wrong-type @ QN-1.options"]);
    }
  });

  it("accepts every target kind except a question", () => {
    for (const target of [
      "GOAL",
      "AC-1",
      "NG-2",
      "DF-3",
      "DC-4",
      "RS-5",
      "SL-6",
      "TP-7",
      "L12-0123456789ab",
    ]) {
      expect(codes({ questions: [question({ target })] }), target).toEqual([]);
    }
    for (const target of ["QN-2", "x", "", "AC-0"]) {
      expect(codes({ questions: [question({ target })] }).length, target).toBe(
        1,
      );
    }
  });

  it("lets a question of any class recommend, and only one of its labels", () => {
    for (const cls of ["divergence", "blind-spot", "untestable"]) {
      expect(
        codes({ questions: [question({ class: cls, recommended: "a" })] }),
        cls,
      ).toEqual([]);
      expect(
        codes({
          questions: [
            question({
              class: cls,
              recommended: "a",
              recommended_reason: "because",
            }),
          ],
        }),
        cls,
      ).toEqual([]);
    }
    expect(codes({ questions: [question({ recommended: "z" })] })).toEqual([
      "unknown-option @ QN-1.recommended",
    ]);
    expect(
      codes({ questions: [question({ recommended: "a", options: [] })] }),
    ).toEqual(["unknown-option @ QN-1.recommended"]);
  });

  it("refuses an empty recommendation reason and a reason with no recommendation", () => {
    expect(
      codes({
        questions: [question({ recommended: "a", recommended_reason: "" })],
      }),
    ).toEqual(["empty-value @ QN-1.recommended_reason"]);
    expect(
      codes({
        questions: [question({ recommended: "a", recommended_reason: "  " })],
      }),
    ).toEqual(["empty-value @ QN-1.recommended_reason"]);
    expect(
      codes({ questions: [question({ recommended_reason: "because" })] }),
    ).toEqual(["reason-without-recommendation @ QN-1.recommended_reason"]);
  });

  it("reports only the empty value for an empty reason with no recommendation", () => {
    expect(
      codes({ questions: [question({ recommended_reason: "" })] }),
    ).toEqual(["empty-value @ QN-1.recommended_reason"]);
  });

  it("defaults answers to an empty list; an explicit empty list means the same", () => {
    const absent = validateQuestions({ questions: [question()] });
    const empty = validateQuestions({ questions: [question()], answers: [] });
    expect(absent).toEqual(empty);
    expect(absent.ok && absent.value.answers).toEqual([]);
  });

  it("accepts an answer with every optional field and without", () => {
    const full = validateQuestions({
      questions: [question()],
      answers: [answer({ option: "a", comment_url: "https://example.com/x" })],
    });
    expect(full.ok && full.value.answers[0]).toMatchObject({
      question: "QN-1",
      option: "a",
      comment_url: "https://example.com/x",
      channel: "file",
    });
    const bare = validateQuestions({
      questions: [question()],
      answers: [answer()],
    });
    expect(bare.ok && bare.value.answers[0]).not.toHaveProperty("option");
    expect(bare.ok && bare.value.answers[0]).not.toHaveProperty("comment_url");
  });

  it("accepts a free answer that names no option", () => {
    expect(
      codes({
        questions: [question()],
        answers: [answer({ answer: "something else entirely" })],
      }),
    ).toEqual([]);
  });

  it("checks that an answer points at a question and that each question is answered at most once", () => {
    expect(
      codes({
        questions: [question()],
        answers: [answer({ question: "QN-2" })],
      }),
    ).toEqual(["unknown-question @ answers.QN-2.question"]);
    expect(
      codes({ questions: [question()], answers: [answer(), answer()] }),
    ).toEqual(["duplicate-answer @ answers.QN-1.question"]);
    expect(
      codes({
        questions: [question(), question({ id: "QN-2" })],
        answers: [answer(), answer({ question: "QN-2" })],
      }),
    ).toEqual([]);
  });

  it("checks the chosen option against the question's options", () => {
    expect(
      codes({ questions: [question()], answers: [answer({ option: "z" })] }),
    ).toEqual(["unknown-option @ answers.QN-1.option"]);
  });

  it("accepts provisional only as true, until only with provisional, and keeps them on the answer", () => {
    const ok = validateQuestions({
      questions: [question()],
      answers: [answer({ provisional: true, until: "legal confirms" })],
    });
    expect(ok.ok && ok.value.answers[0]).toMatchObject({
      provisional: true,
      until: "legal confirms",
    });
    const bare = validateQuestions({
      questions: [question()],
      answers: [answer({ provisional: true })],
    });
    expect(bare.ok && bare.value.answers[0]).not.toHaveProperty("until");
    const table: [string, Record<string, unknown>, string[]][] = [
      [
        "false",
        { provisional: false },
        ["invalid-value @ answers.QN-1.provisional"],
      ],
      [
        "string",
        { provisional: "true" },
        ["invalid-value @ answers.QN-1.provisional"],
      ],
      ["until alone", { until: "x" }, ["invalid-value @ answers.QN-1.until"]],
      [
        "until not a string",
        { provisional: true, until: 3 },
        ["wrong-type @ answers.QN-1.until"],
      ],
      [
        "until empty",
        { provisional: true, until: " " },
        ["empty-value @ answers.QN-1.until"],
      ],
      [
        "until on two lines",
        { provisional: true, until: "a\nb" },
        ["forbidden-character @ answers.QN-1.until"],
      ],
    ];
    for (const [name, over, expected] of table) {
      expect(
        codes({ questions: [question()], answers: [answer(over)] }),
        name,
      ).toEqual(expected);
    }
  });

  it("validates a history: a non-empty list of answers of the same question, none with a history of its own", () => {
    const entry = (over: Record<string, unknown> = {}) =>
      answer({ answer: "older", time: "1999-01-31T12:00:00Z", ...over });
    const ok = validateQuestions({
      questions: [question()],
      answers: [
        answer({
          history: [entry({ provisional: true, until: "x" }), entry()],
        }),
      ],
    });
    expect(ok.ok && ok.value.answers[0]!.history).toHaveLength(2);
    expect(ok.ok && ok.value.answers[0]!.history![0]).toMatchObject({
      provisional: true,
      until: "x",
    });
    const table: [string, Record<string, unknown>, string[]][] = [
      ["not a list", { history: {} }, ["wrong-type @ answers.QN-1.history"]],
      ["empty list", { history: [] }, ["invalid-value @ answers.QN-1.history"]],
      [
        "entry not an object",
        { history: ["x"] },
        ["wrong-type @ answers.QN-1.history[0]"],
      ],
      [
        "entry with its own history",
        { history: [entry({ history: [entry()] })] },
        ["unknown-field @ answers.QN-1.history[0].history"],
      ],
      [
        "entry of another question",
        { history: [entry({ question: "QN-2" })] },
        ["invalid-value @ answers.QN-1.history[0].question"],
      ],
      [
        "entry missing a field",
        {
          history: [
            Object.fromEntries(
              Object.entries(entry()).filter(([k]) => k !== "author"),
            ),
          ],
        },
        ["missing-field @ answers.QN-1.history[0].author"],
      ],
      [
        "entry with an unknown option",
        { history: [entry({ option: "z" })] },
        ["unknown-option @ answers.QN-1.history[0].option"],
      ],
      [
        "entry with until and no provisional",
        { history: [entry({ until: "x" })] },
        ["invalid-value @ answers.QN-1.history[0].until"],
      ],
      [
        "entry with an unknown key",
        { history: [entry({ extra: 1 })] },
        ["unknown-field @ answers.QN-1.history[0].extra"],
      ],
    ];
    for (const [name, over, expected] of table) {
      expect(
        codes({
          questions: [question(), question({ id: "QN-2" })],
          answers: [answer(over)],
        }),
        name,
      ).toEqual(expected);
    }
  });

  it("a history entry carrying a deeply nested history gives the one unknown-field error and no recursion", () => {
    let nested: Record<string, unknown> = answer();
    for (let i = 0; i < 2000; i++) nested = answer({ history: [nested] });
    const doc = {
      questions: [question()],
      answers: [answer({ history: [nested] })],
    };
    expect(() => validateQuestions(doc)).not.toThrow();
    expect(codes(doc)).toEqual([
      "unknown-field @ answers.QN-1.history[0].history",
    ]);
  });

  it("still rejects an unknown key on an answer and a second answer of one question", () => {
    expect(
      codes({
        questions: [question()],
        answers: [answer({ confirmed: true })],
      }),
    ).toEqual(["unknown-field @ answers.QN-1.confirmed"]);
    expect(
      codes({
        questions: [question()],
        answers: [answer({ history: [answer()] }), answer()],
      }),
    ).toEqual(["duplicate-answer @ answers.QN-1.question"]);
  });

  it("accepts the URL schemes http and https only", () => {
    for (const url of ["http://example.com/a", "https://example.com/a?b=1#c"]) {
      expect(
        codes({
          questions: [question()],
          answers: [answer({ comment_url: url })],
        }),
        url,
      ).toEqual([]);
    }
    for (const url of [
      "ftp://example.com",
      "javascript:alert(1)",
      "example.com",
      "https://a b",
      "https://example.com/a b",
      "",
    ]) {
      expect(
        codes({
          questions: [question()],
          answers: [answer({ comment_url: url })],
        }).length,
        url,
      ).toBe(1);
    }
  });

  it("accepts the three channels and nothing else", () => {
    for (const channel of ["file", "chat", "comment"]) {
      expect(
        codes({ questions: [question()], answers: [answer({ channel })] }),
        channel,
      ).toEqual([]);
    }
    for (const channel of ["phone", "email", "File", "", 1]) {
      expect(
        codes({ questions: [question()], answers: [answer({ channel })] })
          .length,
        String(channel),
      ).toBe(1);
    }
  });

  it("accepts the ISO UTC time form only", () => {
    for (const time of ["2000-01-31T12:00:00Z", "2000-01-31T12:00:00.123Z"]) {
      expect(
        codes({ questions: [question()], answers: [answer({ time })] }),
        time,
      ).toEqual([]);
    }
    for (const time of [
      "2000-01-31T12:00:00+01:00",
      "2000-01-31T12:00:00",
      "2000-01-31",
      5,
    ]) {
      expect(
        codes({ questions: [question()], answers: [answer({ time })] }).length,
        String(time),
      ).toBe(1);
    }
  });

  it("parses text", () => {
    expect(parseQuestions('{"questions": []}').ok).toBe(true);
    expect(parseQuestions("[").ok).toBe(false);
  });

  it("treats a question past the limit of 1000 listed errors as faulty, so an answer to it is unknown", () => {
    // Each question has one fault. The last one is met after the list is
    // full; it still counts as faulty, so the answer to it names a question
    // that is not there, and that error is part of the total.
    const bad = (n: number) =>
      question({ id: `QN-${n}`, class: "not-a-class" });
    const count = 1100;
    const r = validateQuestions({
      questions: Array.from({ length: count }, (_, i) => bad(i + 1)),
      answers: [answer({ question: `QN-${count}` })],
    });
    expect(r.ok).toBe(false);
    const errors = r.ok ? [] : r.errors;
    expect(errors).toHaveLength(1001);
    expect(errors.at(-1)).toEqual({
      code: "too-many-errors",
      path: "$",
      message: `${count + 1} errors in total; the first 1000 are listed`,
    });
  });
});
