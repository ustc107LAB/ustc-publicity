const INTERNAL_CITATION = /^\[(?:KB|LIVE|MATERIAL)-[^\]\r\n]{1,100}\]$/i;
const INTERNAL_CITATIONS = /\[(?:KB|LIVE|MATERIAL)-[^\]\r\n]{1,100}\]/gi;
const INCOMPLETE_INTERNAL_CITATION = /\[(?:KB|LIVE|MATERIAL)(?:-[A-Z0-9-]*)?$/i;

// Keep source IDs in the model context for attribution, but never expose them as prose.
export function cleanAssistantAnswer(answer) {
  return String(answer || '')
    .replace(INTERNAL_CITATIONS, '')
    .replace(INCOMPLETE_INTERNAL_CITATION, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+(?=\r?\n)/g, '')
    .trim();
}

export function createAnswerPresentation() {
  let pending = '';
  let visible = '';
  function push(delta) {
    let output = '';
    for (const char of delta) {
      if (!pending) {
        if (char === '[') pending = char;
        else output += char;
      } else if (char === '[') {
        output += pending;
        pending = char;
      } else {
        pending += char;
        if (char === ']') {
          if (!INTERNAL_CITATION.test(pending)) output += pending;
          pending = '';
        } else if (pending.length > 128) {
          output += pending;
          pending = '';
        }
      }
    }
    visible += output;
    return output;
  }
  function finish() {
    if (!INCOMPLETE_INTERNAL_CITATION.test(pending)) visible += pending;
    pending = '';
    return cleanAssistantAnswer(visible);
  }
  return { push, finish };
}

// Only present a source as cited when the answer names its exact supplied ID.
// Otherwise retain retrieval candidates, but label them honestly in the UI.
export function answerSources(answer, candidates) {
  const cited = candidates.filter((source) => answer.includes(`[${source.id}]`));
  return (cited.length ? cited : candidates).map((source) => ({
    ...source,
    cited: cited.length > 0,
  }));
}
