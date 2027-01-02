import { createElement as h, Fragment, type ReactNode } from 'react';

// Untrusted text. It becomes React elements from the short list below and never
// HTML. An image becomes a link, so nothing outside this canvas is fetched.
// Anything not known here stays as it was written. The operator approves from
// this view, so text that markup would hide is shown.

const hidden = new RegExp([
  /(?<=\p{Extended_Pictographic})\uFE0F|(?<=[0-9#*])\uFE0F(?=\u20E3)/u, // part of an emoji
  /(?<=\p{Extended_Pictographic}\uFE0F?|\p{Emoji_Modifier})\u200D(?=\p{Extended_Pictographic})/u, // part of an emoji
  /([\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|[^\P{Cc}\n\t])/u, // 1 shown by its code
].map(part => part.source).join('|'), 'gu');

/** Names the characters that cannot be seen or that turn the reading direction. */
export const showInvisible = (text: string) => text.replace(hidden, (whole: string, found?: string) =>
  found ? `⟨U+${found.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩` : whole);

const inlineToken = new RegExp([
  /\\([\\`*_{}[\]()#+.!|<>~-])/, // 1 escaped character
  /`([^`\n]+)`/, // 2 code
  /(!?)\[([^[\]]+)\]\((https?:\/\/[^\s()<>⟨]+)( "[^"\n]*")?\)/, // 3 image mark, 4 text, 5 address, 6 title
  /(https?:\/\/[^\s<>()[\]"'`*⟨]*[^\s<>()[\]"'`*.,:;!?⟨])/, // 7 bare address
  /\*\*([^\s*](?:[^*]*[^\s*])?)\*\*/, // 8 bold
  /\*([^\s*](?:[^*]*[^\s*])?)\*(?!\*)/, // 9 emphasis
  /(?<!\w)_([^\s_](?:[^_]*[^\s_])?)_(?!\w)/, // 10 emphasis
].map(part => part.source).join('|'), 'g');

function inline(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let end = 0;
  for (const match of text.matchAll(inlineToken)) {
    const [whole, escaped, code, image, label, address, title, bare, bold, star, underscore] = match;
    if (match.index > end) parts.push(text.slice(end, match.index));
    end = match.index + whole.length;
    const url = address ?? bare;
    if (escaped) parts.push(escaped);
    else if (code) parts.push(h('code', null, code));
    else if (url) {
      if (image) parts.push('Image: ');
      parts.push(h('a', { href: url, target: '_blank', rel: 'noreferrer' }, label ?? url));
      // The operator judges where a link goes, which no label can be trusted to say.
      if (label && label !== url) parts.push(' ', h('small', null, `(${url})`));
      if (title) parts.push(title);
    } else if (bold) parts.push(h('strong', null, ...inline(bold)));
    else parts.push(h('em', null, ...inline(star ?? underscore)));
  }
  if (end < text.length) parts.push(text.slice(end));
  return parts;
}

// Backticks after a backtick fence make it ordinary text, as in CommonMark.
const fence = /^ {0,3}(`{3,}(?!.*`)|~{3,})(.*)$/;
const heading = /^ {0,3}(#{1,6})[ \t]+(\S.*)$/;
const rule = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const quote = /^ {0,3}> ?/;
// Five spaces or more after the mark are one space and indented code.
const item = /^( *)([-*+]|\d{1,9}[.)])( {1,4}(?=\S)| (?= {4,}\S))/;
const indented = /^ {4}/;
const startsBlock = (line: string) => !indented.test(line) && [fence, heading, rule, quote, item, /^\|/].some(pattern => pattern.test(line));
const indentOf = (line: string) => line.length - line.trimStart().length;
const deepest = 6;
/** Tabs count as indentation, up to the next column that is a multiple of four. */
const expandTabs = (line: string) => line.split('\t')
  .map((part, index, all) => index < all.length - 1 ? part.padEnd(4 * Math.floor(part.length / 4) + 4) : part).join('');

function blocks(lines: string[], depth = 0): ReactNode[] {
  const found: ReactNode[] = [];
  let at = 0;
  const take = (more: (line: string) => boolean) => {
    const from = at++;
    while (at < lines.length && more(lines[at])) at++;
    return lines.slice(from, at);
  };
  while (at < lines.length) {
    const line = lines[at];
    if (!line.trim()) { at++; continue; }
    if (indented.test(line)) {
      const code = take(next => !next.trim() || indented.test(next));
      found.push(h('pre', null, h('code', null, code.map(next => next.slice(4)).join('\n').trimEnd())));
      continue;
    }
    const open = fence.exec(line);
    if (open) {
      const close = new RegExp(`^ {0,3}${open[1]}${open[1][0]}*[ \\t]*$`);
      const [, ...code] = take(next => !close.test(next));
      at++;
      const info = open[2].trim();
      found.push(h('pre', null, info && h('small', null, info), h('code', null, code.join('\n'))));
      continue;
    }
    const title = heading.exec(line);
    if (title) {
      at++;
      // The panel already uses levels two and three.
      found.push(h('h' + Math.min(6, Math.max(4, title[1].length + 2)), null, ...inline(title[2])));
      continue;
    }
    if (rule.test(line)) { at++; found.push(h('hr')); continue; }
    if (line.startsWith('|')) { found.push(h('pre', null, take(next => next.startsWith('|')).join('\n'))); continue; }
    if (depth < deepest && quote.test(line)) {
      found.push(h('blockquote', null, ...blocks(take(next => quote.test(next)).map(next => next.replace(quote, '')), depth + 1)));
      continue;
    }
    const first = depth < deepest && item.exec(line);
    if (first) {
      const ordered = /\d/.test(first[2]);
      const items: ReactNode[] = [];
      let count = parseInt(first[2]);
      let digits = 0;
      for (let mark: RegExpExecArray | null = first; mark && /\d/.test(mark[2]) === ordered && !rule.test(lines[at]);) {
        const width = mark[0].length;
        const base = indentOf(lines[at]);
        let blank = false;
        const content = take(next => {
          if (!next.trim()) return blank = true;
          const inside = blank ? indentOf(next) >= width : indentOf(next) > base || !startsBlock(next);
          blank = false;
          return inside;
        });
        content[0] = content[0].slice(width);
        const inner = blocks(content.map((next, index) => index ? next.slice(Math.min(width, indentOf(next))) : next), depth + 1);
        const number = parseInt(mark[2]);
        // A number out of order stays as written.
        const value = ordered && number !== count ? number : undefined;
        count = number + 1;
        digits = Math.max(digits, mark[2].length - 1);
        items.push(h('li', { value }, ...inner.map((child, index) => !index && isParagraph(child) ? h(Fragment, null, ...child.props.children) : child)));
        mark = at < lines.length ? item.exec(lines[at]) : null;
      }
      // A long number stands outside the list and would be cut off.
      const style = digits > 2 ? { paddingLeft: `${digits + 2}ch` } : undefined;
      found.push(ordered ? h('ol', { start: parseInt(first[2]) === 1 ? undefined : parseInt(first[2]), style }, ...items) : h('ul', null, ...items));
      continue;
    }
    const text = take(next => !!next.trim() && !startsBlock(next));
    found.push(h(Paragraph, { children: inline(text.map(part => part.trim()).join('\n')) }));
  }
  return found;
}

const Paragraph = ({ children }: { children: ReactNode[] }) => h('p', null, ...children);
const isParagraph = (node: ReactNode): node is React.ReactElement<{ children: ReactNode[] }> =>
  !!node && typeof node === 'object' && 'type' in node && node.type === Paragraph;

export function Markdown({ text }: { text: string }) {
  return h(Fragment, null, ...blocks(showInvisible(text).split('\n').map(expandTabs)));
}
