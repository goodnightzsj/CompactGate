/** Input must already be valid JSON. Strings, including quoted keys and escapes, are left alone. */
export function mapJsonNumbers(text: string, replace: (source: string) => number): string {
  return text.replace(/"[^"\\]*(?:\\.[^"\\]*)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
    token => token.startsWith('"') ? token : String(replace(token)));
}

/** Compare decimals exactly without expanding exponent notation or rounding through Number. */
export function decimalKey(source: string): string {
  const [mantissa, exponent] = source.split(/[eE]/);
  const sign = mantissa.startsWith("-") ? "-" : "";
  const [integer, fraction = ""] = mantissa.slice(sign.length).split(".");
  const digits = (integer + fraction).replace(/^0+/, "");
  if (!digits) return sign + "0";
  const significant = digits.replace(/0+$/, "");
  return sign + significant + "e" + (BigInt(exponent ?? 0) + BigInt(digits.length - significant.length - fraction.length));
}
