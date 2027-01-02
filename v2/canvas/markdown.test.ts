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
    '<pre><code>const a = &quot;&lt;b&gt;&quot;;\n\n- no list</code></pre><p>after</p>');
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
