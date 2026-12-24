/** The spellings of a secret that a response can carry and a reader can
 * turn back into it (src/secret-redaction.ts). Shared by the redaction
 * tests of review 24. */

const unicode = (text: string, upper = false): string => [...text].map((character) => {
  let out = "";
  for (let unit = 0; unit < character.length; unit += 1) {
    const hex = character.charCodeAt(unit).toString(16).padStart(4, "0");
    out += `\\u${upper ? hex.toUpperCase() : hex}`;
  }
  return out;
}).join("");

const percent = (text: string, upper = false): string => [...Buffer.from(text, "utf8")].map((byte) => {
  const hex = byte.toString(16).padStart(2, "0");
  return `%${upper ? hex.toUpperCase() : hex}`;
}).join("");

/** Every spelling, by name. `json` marks the ones a JSON parser decodes;
 * `url` the ones `decodeURIComponent` decodes. */
export function secretSpellings(secret: string): Array<{ name: string; text: string; decode: "none" | "json" | "url" }> {
  const characters = [...secret];
  const mixed = characters.map((character, index) =>
    index % 3 === 0 ? unicode(character, index % 2 === 0) : index % 3 === 1 ? character : unicode(character)).join("");
  const mixedUrl = characters.map((character, index) => index % 2 === 0 ? percent(character, index % 4 === 0) : character).join("");
  return [
    { name: "as written", text: secret, decode: "none" },
    { name: "JSON.stringify content", text: JSON.stringify(secret).slice(1, -1), decode: "json" },
    { name: "every character as a lower-case unicode escape", text: unicode(secret), decode: "json" },
    { name: "every character as an upper-case unicode escape", text: unicode(secret, true), decode: "json" },
    { name: "one unicode escape, of the hyphen or the first character", text: secret.includes("-") ? secret.replace("-", "\\u002d") : unicode(characters[0]!) + characters.slice(1).join(""), decode: "json" },
    { name: "unicode escapes mixed with plain characters", text: mixed, decode: "json" },
    { name: "percent-encoded, lower case", text: percent(secret), decode: "url" },
    { name: "percent-encoded, upper case", text: percent(secret, true), decode: "url" },
    { name: "percent-encoding mixed with plain characters", text: mixedUrl, decode: "url" },
  ];
}

/** Whether `text` still yields the secret: as written, after JSON string
 * decoding of every escape, or after URL decoding. */
export function yieldsSecret(text: string, secret: string): boolean {
  if (text.includes(secret)) return true;
  const unescaped = text.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\([/"\\])/g, "$1");
  if (unescaped.includes(secret)) return true;
  const decoded = text.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return decoded.includes(secret);
}
