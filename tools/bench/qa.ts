// LongMemEval-style QA stage for `pnpm bench:qa`: answer prompt, per-type judge prompts, verdict parsing, summary.
// Pure functions only (unit-tested); the HTTP and Postgres wiring lives in qa-cli.ts.
// The judge prompts below are reconstructed from the LongMemEval paper/repo (evaluate_qa.py) from memory, NOT copied from
// it: diff them against the official file before quoting a score as "the LongMemEval protocol".

export interface QaQuestion {
  id: string;
  type: string;
  question: string;
  answer: string;
  questionDate: string;
}

export const isAbstention = (id: string): boolean => id.endsWith("_abs");

export function answerPrompt(contexts: readonly string[], q: Pick<QaQuestion, "question" | "questionDate">): string {
  return (
    "I will give you several history chats between you and a user. Please answer the question based on the relevant chat history.\n\n\n" +
    `History Chats:\n\n${contexts.join("\n\n---\n\n")}\n\nCurrent Date: ${q.questionDate}\nQuestion: ${q.question}\nAnswer:`
  );
}

export function judgePrompt(q: QaQuestion, hypothesis: string): string {
  const tail = `Question: ${q.question}\n\n`;
  if (isAbstention(q.id)) {
    return (
      "I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. " +
      "The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\n" +
      `${tail}Explanation: ${q.answer}\n\nModel Response: ${hypothesis}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only.`
    );
  }
  if (q.type === "single-session-preference") {
    return (
      "I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. " +
      "The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.\n\n" +
      `${tail}Rubric: ${q.answer}\n\nModel Response: ${hypothesis}\n\nIs the model response correct? Answer yes or no only.`
    );
  }
  let extra = "";
  if (q.type === "temporal-reasoning") {
    extra =
      " In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct.";
  } else if (q.type === "knowledge-update") {
    extra =
      " If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.";
  }
  return (
    "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. " +
    "If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no." +
    `${extra}\n\n${tail}Correct Answer: ${q.answer}\n\nModel Response: ${hypothesis}\n\nIs the model response correct? Answer yes or no only.`
  );
}

/** Removes a reasoning block a thinking model may emit, so it never reaches the judge or a verdict. */
export const stripThinking = (text: string): string => text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();

/** The official check is `'yes' in response.lower()`; kept, after stripping reasoning. */
export const parseVerdict = (text: string): boolean => stripThinking(text).toLowerCase().includes("yes");

export interface QaRecord {
  id: string;
  type: string;
  abstention: boolean;
  correct: boolean;
}

const rate = (rs: readonly QaRecord[]) => ({ n: rs.length, accuracy: rs.length === 0 ? 0 : rs.filter((r) => r.correct).length / rs.length });

export function summarize(records: readonly QaRecord[]) {
  if (records.length === 0) throw new Error("no questions were evaluated; refusing to report accuracy over zero questions");
  const types = [...new Set(records.map((r) => r.type))].sort();
  const byType = Object.fromEntries(types.map((t) => [t, rate(records.filter((r) => r.type === t))]));
  const taskAveraged = types.reduce((s, t) => s + byType[t]!.accuracy, 0) / types.length;
  return { overall: rate(records), taskAveraged, abstention: rate(records.filter((r) => r.abstention)), byType };
}
