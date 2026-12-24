// Words and synonyms used to match a question to policy sections.

export const STOPWORDS = new Set((
  'a an and are as at be been but by can could do does doing did for from had has have how i if in into is it its ' +
  'me my of on or our should so than that the their them then there these they this to too was we were what when ' +
  'where which who whom why will with would you your am any all about after before again just more most no nor not ' +
  'only own same some such up down out off over under very s t don need needs get got happen happens happened ' +
  'someone something anyone staff member policy policies tell resident residents please'
).split(' '));

/**
 * Everyday words staff use, mapped to the words the policies use.
 * Keyword search only finds the words that are actually in a policy, so this bridges the gap
 * (vector search, when an embeddings key is set, handles the rest).
 */
export const SYNONYMS: Record<string, string[]> = {
  tablet: ['medication'], tablets: ['medication'], pill: ['medication'], pills: ['medication'],
  meds: ['medication'], medicine: ['medication'], medicines: ['medication'], drugs: ['medication'],
  mar: ['medication', 'record'],
  poorly: ['sick', 'unwell'], ill: ['sick', 'unwell'], illness: ['sick', 'unwell'],
  vomit: ['vomiting'], vomited: ['vomiting'], diarrhea: ['diarrhoea'], norovirus: ['vomiting', 'diarrhoea'], bug: ['vomiting'],
  fell: ['fall'], fallen: ['fall'], floor: ['fall'],
  family: ['visitors'], relatives: ['visitors'], relative: ['visitors'], friends: ['visitors'], visit: ['visitors'],
  smoke: ['fire'], alarm: ['fire'], evacuate: ['evacuation'],
  abuse: ['safeguarding'], abused: ['safeguarding', 'abuse'], neglect: ['safeguarding'], bruise: ['safeguarding'], bruises: ['safeguarding'],
  whistleblow: ['whistleblowing'], whistleblower: ['whistleblowing'], wrongdoing: ['whistleblowing'],
  gloves: ['protective'], apron: ['protective'], aprons: ['protective'], ppe: ['protective', 'gloves'],
  phone: ['reporting'], call: ['reporting'],
  late: ['hours'],
  lunchtime: ['lunch', 'mealtime'], lunch: ['mealtime'], dinner: ['mealtime'], breakfast: ['mealtime'],
  hear: ['acknowledgement', 'outcome'], reply: ['acknowledgement'], response: ['acknowledgement'],
  trouble: ['unfairly', 'disciplined', 'protection'], sacked: ['lose', 'job'], fired: ['lose', 'job'],
  keep: ['kept'], kept: ['keep'], retain: ['kept'], stored: ['kept', 'storage'],
  long: ['years', 'hours', 'minutes', 'days'], often: ['every'], frequently: ['every'],

};

export function words(text: string): string[] {
  return text.toLowerCase().replace(/[’']/g, '').match(/[a-z0-9]+/g) ?? [];
}

/** The question's meaningful words, each with its synonyms: one group per word. */
export function queryGroups(question: string): string[][] {
  const seen = new Set<string>();
  const groups: string[][] = [];
  for (const w of words(question)) {
    if (STOPWORDS.has(w) || w.length < 2 || seen.has(w)) continue;
    seen.add(w);
    groups.push([w, ...(SYNONYMS[w] ?? [])]);
  }
  return groups;
}

/** A light English stemmer, used by the in-browser search (Postgres uses its own). */
export function stem(w: string): string {
  w = w.toLowerCase();
  if (w.length <= 3) return w;
  for (const [suf, rep] of [['ies', 'y'], ['sses', 'ss'], ['ing', ''], ['edly', ''], ['ed', ''], ['ly', ''], ['es', ''], ['s', '']] as const) {
    if (w.endsWith(suf) && w.length - suf.length >= 3) return w.slice(0, -suf.length) + rep;
  }
  return w;
}

/** Share of the question's words (or their synonyms) that a section contains: 0 to 1. */
export function coverage(groupStems: string[][], sectionStems: Set<string>): number {
  if (!groupStems.length) return 0;
  const hit = groupStems.filter(g => g.some(s => sectionStems.has(s))).length;
  return hit / groupStems.length;
}
