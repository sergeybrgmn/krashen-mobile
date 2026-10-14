export type TextPart =
  | { kind: 'text'; text: string }
  | { kind: 'link'; text: string; url: string };

// http(s) URLs, bare `www.` hosts, and email addresses. Bare domains without
// `www.` ("example.com") are left alone — "Node.js" and "e.g." would match too.
const LINK_RE = /\bhttps?:\/\/[^\s<>"]+|\bwww\.[^\s<>"]+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gi;
// Sentence punctuation that follows a link in prose rather than belonging to it.
const TRAILING_PUNCT = /[.,;:!?'"’”»]+$/;

/** Drop trailing punctuation, and a closing paren unless the URL opened one: "(see www.x.com)". */
function trimLink(raw: string): string {
  let s = raw.replace(TRAILING_PUNCT, '');
  while (s.endsWith(')') && (s.match(/\(/g)?.length ?? 0) < (s.match(/\)/g)?.length ?? 0)) {
    s = s.slice(0, -1).replace(TRAILING_PUNCT, '');
  }
  return s;
}

/** Split plain text into runs of text and tappable links, in order. */
export function splitLinks(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(LINK_RE)) {
    const start = match.index ?? 0;
    const linkText = trimLink(match[0]);
    if (!linkText) continue;
    if (start > last) parts.push({ kind: 'text', text: text.slice(last, start) });
    const url = /^https?:\/\//i.test(linkText)
      ? linkText
      : /^www\./i.test(linkText)
        ? `https://${linkText}`
        : `mailto:${linkText}`;
    parts.push({ kind: 'link', text: linkText, url });
    last = start + linkText.length;
  }
  if (last < text.length) parts.push({ kind: 'text', text: text.slice(last) });
  return parts;
}
