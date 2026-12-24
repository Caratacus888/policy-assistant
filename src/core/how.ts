// The "How this works" box, in plain English.
export const HOW_IT_WORKS = `<h3>How this works</h3>
<p>Staff ask a question in their own words. The answer comes only from the care home's own policies, and the app checks it before showing it.</p>
<ol>
<li><b>Search the policies.</b> Each policy is split into numbered sections (for example MED-3, "Recording"). The app finds the sections that best match the question, using keyword search and, when it's switched on, search by meaning.</li>
<li><b>Stop early if nothing matches.</b> If no section is close enough, the app says the question isn't covered and points you to the senior on shift. The AI is never asked, so it can't make something up.</li>
<li><b>Ask the AI using only those sections.</b> The AI writes a short answer and must quote the exact sentences it used.</li>
<li><b>Check every quote.</b> The app checks, in code, that each quote is word for word in the section it names. Quotes that aren't are removed. If nothing checkable is left, the answer isn't shown at all.</li>
<li><b>Safety warnings.</b> Questions about emergencies always show "call 999" first, and questions about an individual resident's dose are pointed to their care plan and MAR chart.</li>
<li><b>Measure it.</b> A set of test questions with known answers (the evals) scores the search and the answers, so any change can be checked before it goes live.</li>
</ol>
<p class="small muted">In short: the AI reads and writes, the rules check, and a person decides.</p>`;
