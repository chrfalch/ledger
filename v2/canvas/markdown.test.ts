import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from './Markdown.js';

const html = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));

test('a review comment reads as formatted text', () => {
  assert.equal(html('## Title\n\nOne **bold**, *soft* and `a*b*`\nnext line'),
    '<h4>Title</h4><p>One <strong>bold</strong>, <em>soft</em> and <code>a*b*</code>\nnext line</p>');
  assert.equal(html('- a\n  - b\n- c\n\n3. x\n4. y'), '<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul><ol start="3"><li>x</li><li>y</li></ol>');
  assert.equal(html('> quoted\n> more\n\n---'), '<blockquote><p>quoted\nmore</p></blockquote><hr/>');
  assert.equal(html('```ts\nconst a = "<b>";\n\n- no list\n```\nafter'),
    '<pre><small>ts</small><code>const a = &quot;&lt;b&gt;&quot;;\n\n- no list</code></pre><p>after</p>');
  assert.equal(html('```\nnever closed'), '<pre><code>never closed</code></pre>');
  assert.equal(html('snake_case_name and 2 * 3 * 4'), '<p>snake_case_name and 2 * 3 * 4</p>');
});

test('untrusted text gives no HTML, no image and no unsafe link', () => {
  assert.equal(html('<img src=x onerror=alert(1)><script>x</script>'),
    '<p>&lt;img src=x onerror=alert(1)&gt;&lt;script&gt;x&lt;/script&gt;</p>');
  const link = (url: string, text = url) => `<a href="${url}" target="_blank" rel="noreferrer">${text}</a>`;
  assert.equal(html('![a chart](https://example.org/x.png)'), `<p>Image: ${link('https://example.org/x.png', 'a chart')}</p>`);
  assert.equal(html('[docs](https://example.org/a) https://example.org/b.'),
    `<p>${link('https://example.org/a', 'docs')} ${link('https://example.org/b')}.</p>`);
  for (const url of ['javascript:alert(1)', 'data:text/html,x', '//example.org', 'JaVaScript:alert(1)'])
    assert.doesNotMatch(html(`[x](${url})`), /<a/, url);
  assert.doesNotMatch(html('![x](https://example.org/x.png)'), /<img/);
});

test('hostile text is rendered in reasonable time', () => {
  const start = performance.now();
  for (const part of ['[', '![', '*', '**a', '`', '> ', '- ', '[a](', '  - ', '_a']) html(part.repeat(Math.floor(20_000 / part.length)));
  assert.ok(performance.now() - start < 2000);
});

test('a fence follows CommonMark, and the words after it are shown', () => {
  const text = html('```approve this``` and delete prod');
  assert.match(text, /approve this.* and delete prod/);
  assert.doesNotMatch(text, /<pre>/);
  assert.equal(html('```sh delete prod\nls\n```'), '<pre><small>sh delete prod</small><code>ls</code></pre>');
  assert.equal(html('~~~ a `b`\nls\n~~~'), '<pre><small>a `b`</small><code>ls</code></pre>');
  // Not closing fences: indented too far, too short, or with words after it.
  assert.equal(html('````\na\n    ````\n```\n```` b\n````\nafter'), '<pre><code>a\n    ````\n```\n```` b</code></pre><p>after</p>');
});

test('words beside a link and numbers of a list are shown as written', () => {
  assert.match(html('[docs](https://example.org/a "delete prod")'), />docs<\/a> &quot;delete prod&quot;/);
  assert.equal(html('1. a\n7. b\n8. c'), '<ol><li>a</li><li value="7">b</li><li>c</li></ol>');
});

test('a label that looks like another address shows the real one', () => {
  const shown = (label: string, url = 'https://evil.example/x') => html(`[${label}](${url})`).replace(/<[^>]*>/g, '');
  for (const label of ['https://example.org/x', 'example.org', 'see www.example.org/a', 'HTTP://EXAMPLE.ORG', '192.168.0.1', 'example.\u200borg', 'example。org'])
    assert.match(shown(label), /\(https:\/\/evil\.example\/x\)$/, label);
  assert.equal(shown('https://example.org/a', 'http://example.org/a'), 'https://example.org/a (http://example.org/a)');
  assert.equal(shown('the docs'), 'the docs');
  assert.equal(shown('v1.2'), 'v1.2');
  for (const label of ['https://example.org/', 'https://example.org', 'example.org']) assert.equal(shown(label, 'https://example.org/'), label);
});

test('invisible and direction-changing characters are shown, emoji stay whole', () => {
  for (const code of [0x200b, 0x202e, 0x2066, 0x2028, 0xfeff, 0xad, 0x3164, 0xe0041, 0xfe01]) {
    const name = `⟨U+${code.toString(16).toUpperCase().padStart(4, '0')}⟩`;
    const mark = String.fromCodePoint(code);
    for (const text of [`a${mark}b`, `${mark}a`, `\`a${mark}\``, `\`\`\`\n${mark}a\n\`\`\``, `- a\n  ${mark}b`, `[a${mark}](https://example.org/)`, `https://example.org/${mark}a`])
      assert.ok(html(text).includes(name), `${name} in ${JSON.stringify(text)}`);
  }
  const emoji = '👩‍⚕️ ❤️ 👍🏽 🏳️‍🌈 1️⃣ 👩🏽‍💻';
  assert.equal(html(emoji), `<p>${emoji}</p>`);
});

test('no visible text is lost, whatever the markup around it', () => {
  let seed = 7;
  const random = (limit: number) => (seed = (seed * 48271) % 2147483647) % limit;
  const marks = ['\n', '\n', '\n\n', ' ', ' ', '  ', '    ', '```', '````', '\n```', '\n```\n', '~~~', '\n~~~', '`', '``', '*', '**', '_', '__', '# ', '\n## ', '\n- ', '\n  - ', '\n* ',
    '\n1. ', '\n> ', '> ', '\n>', '\n---\n', '|', '\n| ', '\\', '!', '[', ']', '(', ')', '<b>', '<!--', '-->', '&amp;', '\t',
    '[a](https://example.org/)', '![b](https://example.org/ "c d")', '[e.org](https://example.org/)', 'https://example.org/'];
  // Markup characters may go. The rest must be there, in the same order.
  const plain = (text: string) => text.replaceAll('https://example.org/', '').replaceAll('Image: ', '').replace(/[\s\\`*_~#>|[\]()+.!"1-]/g, '');
  const text = (markup: string) => markup.replace(/<[^>]*>/g, '')
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#x27;', "'").replaceAll('&amp;', '&');
  for (let round = 0; round < 20_000; round++) {
    let draft = '';
    for (let part = 2 + random(14); part; part--) draft += random(5) < 2 ? ['drop', 'x', 'é', '漢', '$9', 'a=b;', "it's", '%'][random(8)] + random(1000) : marks[random(marks.length)];
    assert.equal(plain(text(html(draft))), plain(draft), JSON.stringify(draft));
  }
});
