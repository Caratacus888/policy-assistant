/** A policy section found by the search. */
export interface Hit {
  ref: string;
  code: string;
  title: string;
  heading: string;
  body: string;
  score: number;     // search rank score (higher is better)
  coverage: number;  // share of the question's words this section contains, 0 to 1
}

export interface Searcher {
  search(question: string, k: number): Promise<Hit[]>;
}

/** Sends one prompt to the AI and returns its text reply. */
export interface Llm {
  complete(system: string, user: string): Promise<string>;
}

export interface Citation {
  ref: string;
  title: string;
  heading: string;
  quote: string;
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
  ms: number;
}
