import Markdown, { MarkdownIt } from 'react-native-markdown-display';

import { Colors, Radii, Spacing } from '@/constants/theme';

/** The model answers in Markdown — nothing in `build_response_prompt` asks it
 * to, that is just the default output style — so bold, italics and lists have
 * to be rendered rather than printed. Plain <Text> showed the literal `**`
 * around every emphasis.
 *
 * Every element needs an explicit `color`: the library styles each one
 * separately, and anything left unset falls back to RN's default black, which
 * is invisible on the dark card. Body sizes mirror the old `answer` style so
 * the layout is unchanged; headings are deliberately modest, since a `###` in
 * a 400-token answer is a paragraph label, not a page title. */
const answerMarkdownStyles = {
  body: {
    color: Colors.textPrimary,
    fontSize: 15,
    lineHeight: 24,
  },
  paragraph: {
    color: Colors.textPrimary,
    fontSize: 15,
    lineHeight: 24,
    marginTop: 0,
    marginBottom: 12,
  },
  strong: {
    color: Colors.textPrimary,
    fontWeight: '600' as const,
  },
  em: {
    color: Colors.textPrimary,
    fontStyle: 'italic' as const,
  },
  heading1: {
    color: Colors.textPrimary,
    fontSize: 18,
    lineHeight: 26,
    fontWeight: '600' as const,
    marginBottom: 6,
  },
  heading2: {
    color: Colors.textPrimary,
    fontSize: 17,
    lineHeight: 25,
    fontWeight: '600' as const,
    marginBottom: 6,
  },
  heading3: {
    color: Colors.textPrimary,
    fontSize: 16,
    lineHeight: 24,
    fontWeight: '600' as const,
    marginBottom: 4,
  },
  list_item: {
    color: Colors.textPrimary,
    fontSize: 15,
    lineHeight: 24,
  },
  bullet_list: {
    marginBottom: 8,
  },
  ordered_list: {
    marginBottom: 8,
  },
  blockquote: {
    backgroundColor: 'transparent',
    borderLeftColor: Colors.border,
    borderLeftWidth: 3,
    color: Colors.textMuted,
    marginLeft: 0,
    paddingHorizontal: Spacing.sm,
  },
  link: {
    color: Colors.cyan,
  },
  hr: {
    backgroundColor: Colors.border,
    height: 1,
  },
  code_inline: {
    backgroundColor: Colors.card,
    color: Colors.cyan,
    borderRadius: Radii.sm,
    paddingHorizontal: 4,
    paddingVertical: 2,
    fontSize: 14,
  },
  code_block: {
    backgroundColor: Colors.card,
    borderColor: Colors.border,
    borderRadius: Radii.sm,
    borderWidth: 1,
    color: Colors.textPrimary,
    fontSize: 14,
  },
  fence: {
    backgroundColor: Colors.card,
    borderColor: Colors.border,
    borderRadius: Radii.sm,
    borderWidth: 1,
    color: Colors.textPrimary,
    fontSize: 14,
  },
};

// The library's own parser options plus `linkify`: a bare https://… address in an answer is a
// tappable link too, not only a [label](url) one. A tap opens it in the browser.
const answerMarkdownIt = MarkdownIt({ typographer: true, linkify: true });

/** An answer, rendered as Markdown. */
export function AnswerText({ text }: { text: string }) {
  return (
    <Markdown style={answerMarkdownStyles} markdownit={answerMarkdownIt}>
      {text}
    </Markdown>
  );
}

/** How much of an answer that is still arriving to show: up to the last whitespace,
 * so no word appears half-written, with any `**`, `*` or `` ` `` left open closed for
 * now, so raw markup never flashes. Showing whole sentences or lines instead would be
 * a change here alone. */
export function visibleAnswer(text: string): string {
  // Cut at the last whitespace. A trailing line holding only a list marker goes too:
  // a lone `*` or `-` under a paragraph renders as text (or a heading underline)
  // until its first word arrives.
  let shown = text
    .replace(/\S*$/, '')
    .trimEnd()
    .replace(/(^|\n)[ \t]*(?:[*+-]|\d+[.)])$/, '')
    .trimEnd();
  // A Markdown link still arriving (`[label…` or `[label](https://…` without its `)`) would
  // show as raw brackets until it is whole: hold it back from its `[`. Only while it can
  // still become a link: once something other than `(` follows the `]`, it is a plain
  // bracket (a pronunciation like [ˈxamon], a [sic]) and the text after it must keep coming.
  const linkStart = shown.lastIndexOf('[');
  if (linkStart !== -1 && /^\[[^\]\n]*(?:\](?:\([^)\s]*)?)?$/.test(shown.slice(linkStart))) {
    shown = shown.slice(0, linkStart).trimEnd();
  }

  // An open code span is innermost: close it first. Asterisks inside code spans,
  // open or closed, are literal and don't count.
  let closing = '';
  let markup = shown;
  if ((shown.match(/`/g) ?? []).length % 2 === 1) {
    closing = '`';
    markup = shown.slice(0, shown.lastIndexOf('`'));
  }
  markup = markup.replace(/`[^`]*`/g, '');

  const doubles = (markup.match(/\*\*/g) ?? []).length;
  const rest = markup.replace(/\*\*/g, '');
  const bullets = (rest.match(/^[ \t]*\* /gm) ?? []).length;
  const singles = (rest.match(/\*/g) ?? []).length - bullets;
  // `*` + `**` and `**` + `*` are the same `***`, so the order between them is moot.
  if (singles % 2 === 1) closing += '*';
  if (doubles % 2 === 1) closing += '**';
  return shown + closing;
}
