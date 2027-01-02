import { createElement as h, Fragment, type ReactNode } from 'react';

// Untrusted text. It becomes React elements from the short list below and never
// HTML. An image becomes a link, so nothing outside this canvas is fetched.
// Anything not known here stays as it was written.

const inlineToken = new RegExp([
  /\\([\\`*_{}[\]()#+.!|<>~-])/, // 1 escaped character
  /`([^`\n]+)`/, // 2 code
  /(!?)\[([^[\]]+)\]\((https?:\/\/[^\s()<>]+)(?: "[^"\n]*")?\)/, // 3 image mark, 4 text, 5 address
  /(https?:\/\/[^\s<>()[\]"'`*]*[^\s<>()[\]"'`*.,:;!?])/, // 6 bare address
  /\*\*([^\s*](?:[^*]*[^\s*])?)\*\*/, // 7 bold
  /\*([^\s*](?:[^*]*[^\s*])?)\*(?!\*)/, // 8 emphasis
  /(?<!\w)_([^\s_](?:[^_]*[^\s_])?)_(?!\w)/, // 9 emphasis
].map(part => part.source).join('|'), 'g');

function inline(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let end = 0;
  for (const match of text.matchAll(inlineToken)) {
    const [whole, escaped, code, image, label, address, bare, bold, star, underscore] = match;
    if (match.index > end) parts.push(text.slice(end, match.index));
    end = match.index + whole.length;
    const url = address ?? bare;
    if (escaped) parts.push(escaped);
    else if (code) parts.push(h('code', null, code));
    else if (url) {
      if (image) parts.push('Image: ');
      parts.push(h('a', { href: url, target: '_blank', rel: 'noreferrer' }, label ?? url));
    } else if (bold) parts.push(h('strong', null, ...inline(bold)));
    else parts.push(h('em', null, ...inline(star ?? underscore)));
  }
  if (end < text.length) parts.push(text.slice(end));
  return parts;
}

const fence = /^ {0,3}(`{3,}|~{3,})/;
const heading = /^ {0,3}(#{1,6})[ \t]+(\S.*)$/;
const rule = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const quote = /^ {0,3}> ?/;
const item = /^( *)([-*+]|\d{1,9}[.)])( +)(?=\S)/;
const startsBlock = (line: string) => [fence, heading, rule, quote, item, /^\|/].some(pattern => pattern.test(line));
const indentOf = (line: string) => line.length - line.trimStart().length;
const deepest = 6;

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
    const open = fence.exec(line)?.[1];
    if (open) {
      const [, ...code] = take(next => !(next.trim().startsWith(open) && !next.trim().replaceAll(open[0], '')));
      at++;
      found.push(h('pre', null, h('code', null, code.join('\n'))));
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
      for (let mark: RegExpExecArray | null = first; mark && /\d/.test(mark[2]) === ordered && !rule.test(lines[at]);) {
        const width = mark[0].length;
        const base = indentOf(lines[at]);
        let blank = false;
        const content = take(next => {
          if (!next.trim()) return blank = true;
          const inside = indentOf(next) > base || (!blank && !startsBlock(next));
          blank = false;
          return inside;
        });
        content[0] = content[0].slice(width);
        const inner = blocks(content.map((next, index) => index ? next.slice(Math.min(width, indentOf(next))) : next), depth + 1);
        items.push(h('li', null, ...inner.map((child, index) => !index && isParagraph(child) ? h(Fragment, null, ...child.props.children) : child)));
        mark = at < lines.length ? item.exec(lines[at]) : null;
      }
      found.push(ordered ? h('ol', { start: parseInt(first[2]) === 1 ? undefined : parseInt(first[2]) }, ...items) : h('ul', null, ...items));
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
  return h(Fragment, null, ...blocks(text.split('\n')));
}
