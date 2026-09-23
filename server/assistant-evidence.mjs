// Only present a source as cited when the answer names its exact supplied ID.
// Otherwise retain retrieval candidates, but label them honestly in the UI.
export function answerSources(answer, candidates) {
  const cited = candidates.filter((source) => answer.includes(`[${source.id}]`));
  return (cited.length ? cited : candidates).map((source) => ({
    ...source,
    cited: cited.length > 0,
  }));
}
