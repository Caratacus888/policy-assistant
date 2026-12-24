/** A policy section found by the search. */
export interface Hit {
  ref: string;
  code: string;
  title: string;
  heading: string;
  body: string;
  version?: number;  // the policy version this section comes from
  score: number;     // search rank score (higher is better)
  coverage: number;  // share of the question's words this section contains, 0 to 1
}

export interface Searcher {
  search(question: string, k: number): Promise<Hit[]>;
}

/** The AI's reply, with token counts when the API reports them (used for cost tracking). */
export interface LlmReply {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
}

/** Sends one prompt to the AI and returns its reply. */
export interface Llm {
  complete(system: string, user: string): Promise<LlmReply>;
}

/** An earlier question and answer in the same conversation. */
export interface Turn {
  question: string;
  answer: string;
}

export interface Citation {
  ref: string;
  title: string;
  heading: string;
  quote: string;
  version?: number;
}

export type Status = 'answered' | 'not_covered' | 'unverified';

export interface Result {
  question: string;
  status: Status;
  answer: string;
  citations: Citation[];
  sources: Hit[];          // the sections the answer was based on (or the closest ones)
  notes: string[];         // warnings shown above the answer, e.g. "call 999"
  mode: 'ai' | 'extractive';
  removed: number;         // citations the checks threw out
  ms: number;              // time taken, in milliseconds
  tokensIn: number;        // AI tokens sent (0 when no AI was called)
  tokensOut: number;       // AI tokens received
  followUp: boolean;       // treated as a follow-up to the previous question
}
