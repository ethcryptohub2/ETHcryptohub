import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SupportMarkdown } from './support-markdown.tsx';

test('renders support Markdown as compact safe HTML', () => {
  const html = renderToStaticMarkup(React.createElement(SupportMarkdown, {
    content: '**SOLUSDT · 15m**\n\n- Price: 125 USDT\n- Risk: **Elevated**\n\n| RSI | MACD |\n| --- | --- |\n| 52 | Positive |',
  }));

  assert.match(html, /<strong>SOLUSDT/);
  assert.match(html, /<ul\b/);
  assert.match(html, /<table\b/);
  assert.doesNotMatch(html, /\*\*/);
});

test('does not render raw HTML, active links, or remote images from support text', () => {
  const html = renderToStaticMarkup(React.createElement(SupportMarkdown, {
    content: '<img src=x onerror=alert(1)>\n\n[unsafe](javascript:alert(1))\n\n![tracker](https://example.test/pixel.png)',
  }));

  assert.doesNotMatch(html, /<img\b|href="javascript:/i);
  assert.match(html, /&lt;img/);
});
