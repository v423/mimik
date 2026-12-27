import { getCssSelector } from 'css-selector-generator';
import type { ElementMeta } from '@/core/guides/types';
import { getFieldLabel, isRedactedField, isSensitiveField } from './element-utils';

const SKIP_TEXT = 'script, style, [hidden], [aria-hidden="true"]';

const LINE_SELECTOR =
  'address, article, aside, blockquote, dd, div, dl, dt, fieldset, figcaption, figure, footer, form, h1, h2, h3, h4, h5, h6, header, legend, li, main, nav, ol, option, p, pre, section, table, td, th, tr, ul';

const isTag = <T extends HTMLElement>(el: Element, tag: string): el is T => el.tagName?.toUpperCase() === tag;

export function getCleanText(el: HTMLElement): string | null {
  if (isTag<HTMLInputElement>(el, 'INPUT')) return null;
  const doc = el.ownerDocument ?? document;
  const walker = doc.createTreeWalker(el, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.nodeType === Node.ELEMENT_NODE && (node as Element).matches(SKIP_TEXT)
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
  });
  const finish = (text: string) => {
    const tidy = text.replace(/\s+/g, ' ').trim();
    return tidy.length > 2 ? tidy.slice(0, 80) : null;
  };
  let line = '';
  let owner: Element | null = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      if ((node as Element).tagName === 'BR') {
        const done = finish(line);
        if (done) return done;
        line = '';
        owner = null;
      }
      continue;
    }
    const block = node.parentElement?.closest(LINE_SELECTOR);
    const next = block && el.contains(block) ? block : el;
    if (next !== owner) {
      const done = finish(line);
      if (done) return done;
      line = '';
      owner = next;
    }
    line += node.textContent ?? '';
  }
  return finish(line);
}

export interface FrozenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function freezeRect(el: Element): FrozenRect {
  const { x, y, width, height } = el.getBoundingClientRect();
  return { x, y, width, height };
}

export function extractElementMeta(el: HTMLElement, atEvent?: FrozenRect): ElementMeta {
  const live = freezeRect(el);
  const rect = live.width > 0 || live.height > 0 ? live : (atEvent ?? live);
  let cssSelector: string;
  try {
    cssSelector = getCssSelector(el, { maxCombinations: 100, maxCandidates: 100 });
  } catch {
    cssSelector = el.tagName?.toLowerCase() ?? 'unknown';
  }
  const input = isTag<HTMLInputElement>(el, 'INPUT');
  const isField = input || isTag<HTMLTextAreaElement>(el, 'TEXTAREA') || isTag<HTMLSelectElement>(el, 'SELECT');
  const fixedValue =
    input && (el.readOnly || el.disabled) && !isSensitiveField(el) && !isRedactedField(el) ? el.value : '';
  return {
    source: 'dom',
    tag: el.tagName?.toLowerCase() ?? 'unknown',
    cssSelector,
    textContent: getCleanText(el),
    ariaLabel: el.getAttribute('aria-label'),
    label: isField ? getFieldLabel(el) || fixedValue || null : null,
    placeholder: el.getAttribute('placeholder'),
    altText: isTag<HTMLImageElement>(el, 'IMG') ? el.alt : el.getAttribute('title'),
    name: el.getAttribute('name'),
    role: el.getAttribute('role') || (el.tagName?.toLowerCase() ?? null),
    href: isTag<HTMLAnchorElement>(el, 'A') ? el.href : null,
    inputType: input ? el.type : null,
    dataTestId: el.getAttribute('data-testid') || el.getAttribute('data-test-id') || el.getAttribute('data-qa') || null,
    rect,
    devicePixelRatio: el.ownerDocument?.defaultView?.devicePixelRatio ?? window.devicePixelRatio,
  };
}
