// Space-separated bigrams let unicode61 FTS match two-character terms across the
// entire corpus. Build them on writes so reads never scan every document body.
export function materialBigrams(value) {
  const characters = [
    ...String(value || '')
      .normalize('NFKC')
      .toLowerCase(),
  ];
  const grams = new Set();
  for (let index = 0; index < characters.length - 1; index++) {
    const gram = characters[index] + characters[index + 1];
    if (/^[\p{L}\p{N}]{2}$/u.test(gram)) grams.add(gram);
  }
  return [...grams].join(' ');
}
