import { describe, it, expect } from 'vitest';
import { parseHtml, querySelectorAll, querySelector, closest, textOf, attr, matches, decodeEntities } from './html.ts';

const DOC = `<!DOCTYPE html><html><head><title>T &amp; t</title><script>if (a < b) { x = "</div>"; }</script><style>.a>b{}</style></head>
<body><div id="main" class="wrap big"><ol id="r">
<li class="row ad"><h2><a href="/ad">Ad</a></h2></li>
<li class="row" data-pos="1"><h2><a href="https://a.example/x?y=1&amp;z=2" data-testid="title">A <b>one</b></a></h2><p>snip&nbsp;one &#8217;s</p><img src="x.png"><br></li>
<li class="row" data-pos="2"><h2><a href="https://b.example/">B</a></h2><span><p>snip two</p></span></li>
</ol><!-- <li class="row">commented</li> --><textarea name="q">a &lt;b&gt;</textarea></div></body></html>`;

describe('html: tree + selector subset', () => {
  const doc = parseHtml(DOC);

  it('parses raw-text elements without inventing tags from their content', () => {
    expect(querySelectorAll(doc, 'div').map((n) => n.attrs.id)).toEqual(['main']);
    expect(textOf(querySelector(doc, 'title'))).toBe('');
    expect(querySelector(doc, 'textarea')!.children[0]).toBe('a <b>');
  });

  it('matches tag, id, class, attribute operators, child and descendant combinators, groups', () => {
    expect(querySelectorAll(doc, 'li.row').length).toBe(3);
    expect(querySelectorAll(doc, '#r > li.row[data-pos]').length).toBe(2);
    expect(querySelectorAll(doc, 'li[data-pos="2"] h2 a').map((a) => attr(a, 'href'))).toEqual(['https://b.example/']);
    expect(querySelectorAll(doc, 'a[href^=https]').length).toBe(2);
    expect(querySelectorAll(doc, 'a[href$=".example/"]').length).toBe(1);
    expect(querySelectorAll(doc, 'a[href*=example]').length).toBe(2);
    expect(querySelectorAll(doc, 'div[class~=big]').length).toBe(1);
    expect(querySelectorAll(doc, '#r > h2').length).toBe(0); // h2 is not a direct child of #r
    expect(querySelectorAll(doc, 'a[data-testid=title], li.ad a').length).toBe(2);
  });

  it('decodes entities in attributes and text, collapses whitespace, skips scripts', () => {
    const a = querySelector(doc, 'a[data-testid=title]')!;
    expect(attr(a, 'href')).toBe('https://a.example/x?y=1&z=2');
    expect(textOf(a)).toBe('A one');
    expect(textOf(querySelector(doc, 'li[data-pos="1"] p'))).toBe('snip one \u2019s');
    expect(textOf(doc)).not.toContain('x = ');
    expect(decodeEntities('&#x2019;&rsaquo;&bogus;')).toBe('\u2019\u203a&bogus;');
  });

  it('closest/matches walk ancestors; void and stray end tags do not break nesting', () => {
    const a = querySelector(doc, 'li[data-pos="2"] a')!;
    expect(closest(a, 'li.row')!.attrs['data-pos']).toBe('2');
    expect(matches(a, 'h2 > a')).toBe(true);
    const odd = parseHtml('<div id=a><p>x</span></p><img><p id=b>y</p></div>');
    expect(querySelector(odd, '#a > #b')).not.toBeNull();
  });

  it('a descendant query scoped to an element still sees ancestors above it (DOM semantics)', () => {
    const li = querySelector(doc, 'li[data-pos="1"]')!;
    expect(querySelector(li, '#main a')).not.toBeNull();
  });

  it('rejects selectors outside the subset loudly', () => {
    expect(() => querySelectorAll(doc, 'a:hover')).toThrow(/unsupported selector/);
  });
});
