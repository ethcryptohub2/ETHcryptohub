'use client';

import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

const components: Components = {
  a: ({ children, href }) => href
    ? <a href={href} target="_blank" rel="noopener noreferrer" style={{ color: 'inherit', textDecoration: 'underline' }}>{children}</a>
    : <>{children}</>,
  blockquote: ({ children }) => (
    <blockquote style={{ margin: '6px 0', paddingLeft: 10, borderLeft: '3px solid currentColor', opacity: 0.85 }}>
      {children}
    </blockquote>
  ),
  code: ({ children }) => (
    <code style={{ padding: '1px 4px', borderRadius: 4, background: 'rgba(100, 116, 139, 0.16)', overflowWrap: 'anywhere' }}>
      {children}
    </code>
  ),
  h1: ({ children }) => <h3 style={{ margin: '0 0 6px', fontSize: '1.05em' }}>{children}</h3>,
  h2: ({ children }) => <h3 style={{ margin: '0 0 6px', fontSize: '1.02em' }}>{children}</h3>,
  h3: ({ children }) => <h3 style={{ margin: '0 0 6px', fontSize: '1em' }}>{children}</h3>,
  img: () => null,
  li: ({ children }) => <li style={{ margin: '2px 0' }}>{children}</li>,
  ol: ({ children }) => <ol style={{ margin: '4px 0', paddingLeft: 20 }}>{children}</ol>,
  p: ({ children }) => <p style={{ margin: '0 0 6px' }}>{children}</p>,
  pre: ({ children }) => (
    <pre style={{ maxWidth: '100%', overflowX: 'auto', padding: 8, borderRadius: 6, background: 'rgba(100, 116, 139, 0.12)' }}>
      {children}
    </pre>
  ),
  table: ({ children }) => (
    <div style={{ maxWidth: '100%', overflowX: 'auto', margin: '6px 0' }}>
      <table style={{ borderCollapse: 'collapse', minWidth: '100%', textAlign: 'left' }}>{children}</table>
    </div>
  ),
  td: ({ children }) => <td style={{ border: '1px solid rgba(100, 116, 139, 0.35)', padding: '3px 6px' }}>{children}</td>,
  th: ({ children }) => <th style={{ border: '1px solid rgba(100, 116, 139, 0.35)', padding: '3px 6px' }}>{children}</th>,
  ul: ({ children }) => <ul style={{ margin: '4px 0', paddingLeft: 20 }}>{children}</ul>,
};

export function SupportMarkdown({ content }: { content: string }) {
  return (
    <div style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {content}
      </ReactMarkdown>
    </div>
  );
}
