// Safe Markdown for skill steps. Builds DOM nodes from text only: nothing is ever parsed as HTML, so a skill body
// can't inject markup or script. Supports what skills use: headings, ordered and bulleted lists, fenced code,
// `inline code`, **bold** and paragraphs. Anything else shows as plain text.

import { h } from './ui.js';

/** **bold** and `code` inside a line, as text nodes and elements. */
function inline(text) {
  const out = [];
  const parts = text.split(/(`[^`]+`)/g);
  for (const part of parts) {
    if (!part) continue;
    if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) { out.push(h('code', {}, part.slice(1, -1))); continue; }
    const bits = part.split(/(\*\*[^*]+\*\*)/g);
    for (const b of bits) {
      if (!b) continue;
      if (b.length > 4 && b.startsWith('**') && b.endsWith('**')) out.push(h('strong', {}, b.slice(2, -2)));
      else out.push(b);
    }
  }
  return out;
}

const OL = /^\s*(\d+)[.)]\s+(.*)$/;
const UL = /^\s*[-*+]\s+(?:\[[ xX]\]\s+)?(.*)$/;
const HEADING = /^\s*(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;

/** headingLevel: the level a "#" maps to (the page already has its h1 and h2). */
export function renderMarkdown(src, { headingLevel = 3 } = {}) {
  const root = h('div', { class: 'md' });
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n');
  let para = [];
  let list = null; // { el, type }
  const flushPara = () => { if (para.length) { root.append(h('p', {}, inline(para.join(' ')))); para = []; } };
  const flushList = () => { list = null; };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FENCE.test(line)) {
      flushPara(); flushList();
      const fence = FENCE.exec(line)[1];
      const code = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence); i++) code.push(lines[i]);
      root.append(h('pre', { tabindex: '0' }, h('code', {}, code.join('\n'))));
      continue;
    }
    if (!line.trim()) { flushPara(); flushList(); continue; }
    let m;
    if ((m = HEADING.exec(line))) {
      flushPara(); flushList();
      const level = Math.min(6, headingLevel + Math.max(0, m[1].length - 1));
      root.append(h(`h${level}`, {}, inline(m[2])));
      continue;
    }
    if ((m = OL.exec(line)) || (m = UL.exec(line))) {
      flushPara();
      const type = OL.test(line) ? 'ol' : 'ul';
      if (!list || list.type !== type) {
        list = { type, el: h(type, type === 'ol' && m[1] !== '1' ? { start: m[1] } : {}) };
        root.append(list.el);
      }
      list.el.append(h('li', {}, inline(type === 'ol' ? m[2] : m[1])));
      continue;
    }
    // A wrapped line continues the last list item, otherwise it's paragraph text.
    if (list && /^\s{2,}\S/.test(line)) { list.el.lastElementChild.append(' ', ...inline(line.trim())); continue; }
    flushList();
    para.push(line.trim());
  }
  flushPara();
  return root;
}
