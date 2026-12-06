// Output shaping: charset decoding, text/markdown conversion, autoparse, CSS/XPath-free extract rules.
import * as cheerio from 'cheerio';
import TurndownService from 'turndown';

const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
turndown.remove(['script', 'style', 'noscript', 'iframe', 'svg', 'template']);

export function isTextual(contentType = '') {
  return /^(text\/|application\/(xhtml\+xml|xml|json|ld\+json|javascript|rss\+xml|atom\+xml))|\+xml|\+json/i.test(contentType)
    || contentType === '';
}

export function decodeBody(buf, contentType = '') {
  let charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1];
  if (!charset) {
    const head = buf.subarray(0, 4096).toString('latin1');
    charset = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1];
  }
  try { return new TextDecoder(charset || 'utf-8').decode(buf); } catch { return buf.toString('utf8'); }
}

function absolutize($, baseUrl) {
  $('a[href], link[href]').each((_, el) => { try { el.attribs.href = new URL(el.attribs.href, baseUrl).href; } catch {} });
  $('img[src], script[src], iframe[src], source[src]').each((_, el) => { try { el.attribs.src = new URL(el.attribs.src, baseUrl).href; } catch {} });
}

export function toMarkdown(html, baseUrl) {
  const $ = cheerio.load(html);
  absolutize($, baseUrl);
  $('script, style, noscript, iframe, svg, template, link, meta, input, select, button, textarea').remove();
  // Page chrome. <header>/<footer> inside an article or <main> usually belong to the content (the
  // title lives there), and some sites wrap the whole page in one <form>, so those are kept.
  $('nav, [role="navigation"], [role="banner"], [role="contentinfo"], [role="search"]').remove();
  $('header, footer').filter((_, el) => $(el).closest('article, main').length === 0).remove();
  // Things a reader never sees.
  $('[hidden], [aria-hidden="true"], [style*="display:none"], [style*="display: none"], [style*="visibility:hidden"]').remove();
  // Tracking pixels and decorative images only add "![]()" noise.
  $('img').filter((_, el) => !(el.attribs.alt || '').trim() || el.attribs.width === '1' || el.attribs.height === '1').remove();
  const main = $('main').first().html() || $('[role="main"]').first().html() || $('article').first().html() || $('body').html() || $.html();
  return turndown.turndown(main)
    .replace(/\[\s*\]\([^)]*\)/g, '')        // links left empty after cleanup
    .replace(/^[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function toText(html) {
  const $ = cheerio.load(html);
  $('script, style, noscript, template, svg').remove();
  $('br').replaceWith('\n');
  $('p, div, li, h1, h2, h3, h4, h5, h6, tr, section, article, header, footer').each((_, el) => { $(el).append('\n'); });
  return $('body').text().replace(/[ \t ]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
}

/** Generic structured data any page has: metadata, OpenGraph, JSON-LD, headings, links, images, tables. */
export function autoparse(html, baseUrl) {
  const $ = cheerio.load(html);
  absolutize($, baseUrl);
  const meta = (sel) => $(sel).attr('content') || null;
  const og = {};
  $('meta[property^="og:"], meta[name^="twitter:"]').each((_, el) => {
    const k = el.attribs.property || el.attribs.name;
    og[k] = el.attribs.content;
  });
  const jsonLd = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try { jsonLd.push(JSON.parse($(el).text())); } catch {}
  });
  const links = [];
  const seen = new Set();
  $('a[href]').each((_, el) => {
    const href = el.attribs.href;
    if (!/^https?:/.test(href) || seen.has(href)) return;
    seen.add(href);
    links.push({ url: href, text: $(el).text().replace(/\s+/g, ' ').trim().slice(0, 200) });
  });
  const tables = [];
  $('table').slice(0, 20).each((_, t) => {
    const rows = [];
    $(t).find('tr').each((_, tr) => {
      rows.push($(tr).find('th, td').map((_, c) => $(c).text().replace(/\s+/g, ' ').trim()).get());
    });
    if (rows.length) tables.push(rows);
  });
  return {
    url: baseUrl,
    title: $('title').first().text().trim() || null,
    description: meta('meta[name="description"]'),
    canonical: $('link[rel="canonical"]').attr('href') || null,
    lang: $('html').attr('lang') || null,
    openGraph: og,
    jsonLd,
    headings: $('h1, h2, h3').map((_, h) => ({ level: h.tagName, text: $(h).text().replace(/\s+/g, ' ').trim() })).get().slice(0, 100),
    links: links.slice(0, 1000),
    images: $('img[src]').map((_, i) => ({ src: i.attribs.src, alt: i.attribs.alt || '' })).get().slice(0, 300),
    tables,
  };
}

/**
 * Extract rules: map of field -> rule.
 *   "title": "h1"                                    -> text of first match
 *   "price": { "selector": ".price", "attr": "data-value" }
 *   "links": { "selector": "a", "attr": "href", "all": true }
 *   "items": { "selector": ".card", "all": true, "fields": { "name": "h3", "url": { "selector": "a", "attr": "href" } } }
 *   "html":  { "selector": "#main", "type": "html" }
 */
export function extractRules(html, rules, baseUrl) {
  const $ = cheerio.load(html);
  absolutize($, baseUrl);
  return applyRules($, $.root(), rules);
}

// Visible text only: inline <script>/<style> inside an element are not content.
function cleanText($el) {
  const hasCode = $el.find('script, style, noscript, template').length > 0;
  const src = hasCode ? $el.clone() : $el;
  if (hasCode) src.find('script, style, noscript, template').remove();
  return src.text().replace(/\s+/g, ' ').trim();
}

function applyRules($, scope, rules) {
  const out = {};
  for (const [field, r] of Object.entries(rules)) {
    const rule = typeof r === 'string' ? { selector: r } : r;
    const nodes = rule.selector ? scope.find(rule.selector) : scope;
    const valueOf = (el) => {
      const $el = $(el);
      if (rule.fields) return applyRules($, $el, rule.fields);
      if (rule.attr) return $el.attr(rule.attr) ?? null;
      if (rule.type === 'html') return $el.html();
      return cleanText($el);
    };
    out[field] = rule.all ? nodes.map((_, el) => valueOf(el)).get() : (nodes.length ? valueOf(nodes.get(0)) : null);
  }
  return out;
}
