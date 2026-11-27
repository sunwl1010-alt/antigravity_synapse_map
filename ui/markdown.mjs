import { ByteLru, CACHE_LIMITS, textBytes } from './cache.mjs';

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[ch]);
}

function safeHref(raw) {
  const trimmed = String(raw ?? '').trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return '';
}

export function inlineMarkdown(text) {
  const escaped = escapeHtml(text);
  // Protect inline code spans first so formatting inside code is untouched.
  const codeSpans = [];
  let working = escaped.replace(/`([^`\n]+)`/g, (_m, code) => {
    const token = `\u0000CODE${codeSpans.length}\u0000`;
    codeSpans.push(`<code>${code}</code>`);
    return token;
  });

  working = working
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, url) => {
      const safe = safeHref(url);
      if (!safe) return label;
      return `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    })
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/~~([^~\n]+)~~/g, '<del>$1</del>');

  return working.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeSpans[Number(idx)] ?? '');
}

const isTableRow = (line) => /^\s*\|.*\|\s*$/.test(line);
const isTableDelimiter = (line) => /^\s*\|(?:\s*:?-{3,}:?\s*\|)+\s*$/.test(line);
const tableCells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

function markdownBlocks(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code blocks
    const fenceMatch = /^\s*```([a-zA-Z0-9_+-]*)\s*$/.exec(line);
    if (fenceMatch) {
      const lang = fenceMatch[1];
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const langAttr = lang ? ` data-lang="${escapeHtml(lang)}"` : '';
      html.push(`<pre class="md-pre"${langAttr}><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
      continue;
    }

    // Blank lines
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---|\*\*\*|___)\s*$/.test(line)) {
      html.push('<hr>');
      i += 1;
      continue;
    }

    // Headings
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      html.push(`<h${level} class="md-h">${inlineMarkdown(headingMatch[2])}</h${level}>`);
      i += 1;
      continue;
    }

    // GFM Tables
    if (isTableRow(line) && i + 1 < lines.length && isTableDelimiter(lines[i + 1])) {
      const headers = tableCells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && isTableRow(lines[i])) {
        rows.push(tableCells(lines[i]));
        i += 1;
      }
      html.push(
        `<div class="md-table-wrap"><table class="md-table"><thead><tr>${headers
          .map((h) => `<th>${inlineMarkdown(h)}</th>`)
          .join('')}</tr></thead><tbody>${rows
          .map((r) => `<tr>${r.map((c) => `<td>${inlineMarkdown(c)}</td>`).join('')}</tr>`)
          .join('')}</tbody></table></div>`,
      );
      continue;
    }

    // Blockquote
    if (/^\s*>/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      html.push(`<blockquote class="md-quote">${inlineMarkdown(quoteLines.join('<br>'))}</blockquote>`);
      continue;
    }

    // Unordered / Ordered lists
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\.\s+/.test(line);
      const tag = ordered ? 'ol' : 'ul';
      const items = [];
      while (i < lines.length && /^\s*(?:[-*+]|\d+\.)\s+/.test(lines[i])) {
        items.push(`<li>${inlineMarkdown(lines[i].replace(/^\s*(?:[-*+]|\d+\.)\s+/, ''))}</li>`);
        i += 1;
      }
      html.push(`<${tag} class="md-list">${items.join('')}</${tag}>`);
      continue;
    }

    // Paragraph
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*```/.test(lines[i]) &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^\s*>/.test(lines[i]) &&
      !/^\s*(?:[-*+]|\d+\.)\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    html.push(`<p>${inlineMarkdown(paraLines.join('\n')).replace(/\n/g, '<br>')}</p>`);
  }

  return html.join('');
}

const markdownCache = new ByteLru(CACHE_LIMITS.markdownBytes, CACHE_LIMITS.markdownEntries);

export function clearMarkdownCache() {
  markdownCache.clear();
}

/**
 * Safely render Markdown to HTML with byte-budgeted LRU caching.
 */
export function renderMarkdown(text, useCache = true) {
  const source = String(text ?? '');
  if (!source.trim()) return '';
  if (useCache && source.length * 2 <= CACHE_LIMITS.markdownEntryBytes) {
    const cached = markdownCache.get(source);
    if (cached !== undefined) return cached;
  }
  const rendered = markdownBlocks(source);
  if (useCache && source.length * 2 <= CACHE_LIMITS.markdownEntryBytes) {
    markdownCache.set(source, rendered, textBytes(rendered), 'markdown');
  }
  return rendered;
}
