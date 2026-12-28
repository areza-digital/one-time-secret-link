// The page check behind `bun run verify`, kept separate so the tests can import it.

/** Text from a page, for a message: shortened, and without control or text-direction characters. */
export const shown = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, "?").slice(0, 80);

/**
 * What a page's <script> tags load, and what is wrong with the page. Tags and attributes are listed by HTMLRewriter, an
 * HTML tokenizer, and an SVG <script href> counts as a script. Allowed: same-origin files under /assets/ and JSON data
 * blocks. Anything else that could load code is a problem; inline code is only counted, because the CSP blocks it.
 */
export function scanScripts(html: string): { sources: { src: string; integrity: string | null }[]; problems: string[]; inline: number } {
  const sources: { src: string; integrity: string | null }[] = [];
  const problems: string[] = [];
  let inline = 0;
  let scripts = 0;
  let code = false; // inside a <script> whose text would be inline code, not counted yet
  new HTMLRewriter()
    .on("*", {
      element(element) {
        for (const [name] of element.attributes) if (name.startsWith("on")) problems.push(`event handler attribute: ${shown(name)}`);
      },
    })
    .on("script", {
      element(element) {
        scripts++;
        code = false;
        // getAttribute returns the first occurrence of an attribute, as the browser does.
        if (element.getAttribute("href") !== null || element.getAttribute("xlink:href") !== null) {
          problems.push("script with an href");
          return;
        }
        const src = element.getAttribute("src");
        if (src !== null) {
          if (/^\/assets\/[A-Za-z0-9._-]+\.js$/.test(src)) sources.push({ src, integrity: element.getAttribute("integrity") });
          else problems.push(`script from outside /assets/: ${shown(src)}`);
          return;
        }
        const type = (element.getAttribute("type") ?? "").trim().toLowerCase();
        code = type !== "application/json" && type !== "application/ld+json";
      },
      text(chunk) {
        if (code && chunk.text.trim()) {
          inline++;
          code = false;
        }
      },
    })
    .transform(html);

  // The rest is read off the raw text, so that no difference between this tokenizer and a browser's can hide it.
  // A <script> written where the tokenizer sees none (a comment, an attribute value, raw text) is refused.
  if ((html.match(/<script[\t\n\f\r />]/gi)?.length ?? 0) !== scripts) problems.push("a <script> the scan cannot read (in a comment, a value or raw text)");
  // The policy allows our own origin inside such a frame too, and an escaped srcdoc hides the tag from the lines above.
  if (/\bsrcdoc\s*=/i.test(html)) problems.push("a frame with its own page (srcdoc)");
  // No directive of the policy stops a refresh. An entity in the value could spell the word.
  if (/\bhttp-equiv\s*=\s*["']?(?:refresh|[^"'\s>]*&)/i.test(html)) problems.push("a meta refresh, which sends the browser elsewhere");
  if (/[\s/"']ping\s*=/i.test(html)) problems.push("a link with ping, which sends the page's address, key included, to a server");
  // A NUL or U+FFFD: these are not the bytes of a UTF-8 page, and a browser may read other text than this (UTF-16).
  if (/[\0\uFFFD]/.test(html)) problems.push("not plain UTF-8 text");
  return { sources, problems, inline };
}
