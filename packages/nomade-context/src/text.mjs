// Text normalisation, tokenisation for retrieval, and honest token estimation.
// No proprietary tokenizer is assumed: estimates are heuristics, labelled as such.

const STOP = new Set(`a ai au aux avec ce ces cet cette d da dans de des du elle en et est eu il ils je l la le les leur lui m ma mais me mes moi mon n ne nos notre nous on ou par pas pour qu que qui s sa se ses son sont sur t ta te tes toi ton tu un une vos votre vous y ete etre fait faire plus sans sous si tout tous
an and are as at be been but by for from has have if in into is it its no not of on or so such that the their then there these this to was were will with we you your our can do does did what which who how where when`.split(/\s+/));

export function fold(text) {
  return text.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

// Light, deterministic FR/EN suffix stripping. Deliberately conservative:
// it only needs to merge plural/singular and a few verb forms.
export function stem(t) {
  if (t.length <= 3 || /\d/.test(t)) return t;
  for (const s of ['ements', 'ement', 'ations', 'ation', 'ings', 'ing', 'ees', 'ee', 'es', 'ed', 's', 'x', 'e']) {
    if (t.endsWith(s) && t.length - s.length >= 3) return t.slice(0, -s.length);
  }
  return t;
}

export function terms(text) {
  const out = [];
  for (const raw of fold(text).split(/[^a-z0-9]+/)) {
    if (!raw || raw.length > 40 || STOP.has(raw)) continue;
    out.push(stem(raw));
  }
  return out;
}

// Token estimators. `conservative` is the max of the heuristics and is what
// budgets are enforced against. A caller may inject an exact local counter.
export function estimateTokens(text, exact) {
  const chars = text.length; // UTF-16 units: >= code points, so conservative
  const bytes = Buffer.byteLength(text, 'utf8');
  const words = (text.match(/\S+/g) || []).length;
  const est = {
    chars_div_4: Math.ceil(chars / 4),
    bytes_div_3_5: Math.ceil(bytes / 3.5),
    words_x_1_6: Math.ceil(words * 1.6)
  };
  const conservative = Math.max(est.chars_div_4, est.bytes_div_3_5, est.words_x_1_6);
  if (typeof exact === 'function') {
    const n = exact(text);
    if (Number.isSafeInteger(n) && n >= 0) return {tokens: n, method: 'exact-local', heuristics: est};
  }
  return {tokens: conservative, method: 'heuristic-max(chars/4,bytes/3.5,words*1.6)', heuristics: est};
}

export const tokensOf = (text, exact) => estimateTokens(text, exact).tokens;
