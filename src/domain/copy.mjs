// Product wording for sentences the datasets carry.
//
// The taxonomy and the registry packs were written by the pipeline that built
// them, in its own words. The product has its own words for the same rules, so
// a known phrase is shown in the product's words and anything else is printed
// as the dataset wrote it. Nothing here changes what a rule means; it only
// changes how the rule is said, and the map is explicit so a reviewer can see
// every substitution.

const SUBSTITUTIONS = Object.freeze([
  // "a denominator" is a number; the product talks about what the Hangar counts.
  [/完成度分母/g, '完成度统计范围'],
  [/客运分母门槛/g, '客运统计门槛'],
  [/计入分母/g, '计入完成度'],
  // The state key is an internal name; the word on the chip is the product's.
  [/单独标记为 excluded/g, '单独标记为「不计入」'],
]);

/** One dataset sentence in the product's words. */
export function datasetCopy(text) {
  let output = String(text || '');
  for (const [pattern, replacement] of SUBSTITUTIONS) output = output.replace(pattern, replacement);
  return output;
}
