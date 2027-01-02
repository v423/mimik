import { getCleanText } from '@/core/capture/dom/element-meta';
import type { ElementMeta, FrameHint } from '@/core/guides/types';

interface FindResult {
  element: HTMLElement | null;
  score: number;
  matchDetails: Record<string, number>;
}

interface FrameScope {
  doc: Document;
  frames: HTMLElement[];
  indices: number[];
}

const THRESHOLD = 0.5;
const MAX_FRAME_DEPTH = 8;
const FRAME_SELECTOR = 'iframe, frame, object';
const MIN_FRAME_LEVEL_SCORE = 0.4;
const MIN_FRAME_LEAF_SCORE = 0.5;

const WEIGHTS: Record<string, number> = {
  textContent: 0.3,
  cssSelector: 0.2,
  ariaLabel: 0.15,
  dataTestId: 0.1,
  name: 0.08,
  placeholder: 0.07,
  role: 0.05,
  href: 0.05,
};

const FRAME_WEIGHTS = {
  id: 0.25,
  src: 0.25,
  dataTestId: 0.2,
  name: 0.2,
  cssSelector: 0.15,
  title: 0.1,
} as const;

function normalize(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

function compareText(stored: string, candidate: string): number {
  if (stored === candidate) return 1.0;
  const a = normalize(stored);
  const b = normalize(candidate);
  if (a === b) return 0.8;
  if (a.startsWith(b) || b.startsWith(a)) return 0.6;
  return 0;
}

function compareHref(stored: string, candidate: string): number {
  if (stored === candidate) return 1.0;
  try {
    const a = new URL(stored);
    const b = new URL(candidate);
    return a.origin === b.origin && a.pathname === b.pathname ? 0.8 : 0;
  } catch {
    return compareText(stored, candidate);
  }
}

function compareFrameSrc(stored: string, frame: HTMLElement): number {
  const propSrc =
    'src' in frame && typeof (frame as HTMLIFrameElement).src === 'string' ? (frame as HTMLIFrameElement).src : '';
  const attrSrc = frame.getAttribute('src') ?? '';
  const candidate = propSrc || attrSrc;
  if (!candidate) return 0;
  if (stored === candidate || stored === attrSrc) return 1.0;

  const base = frame.ownerDocument?.location?.href || 'https://localhost/';
  try {
    const a = new URL(stored, base);
    const b = new URL(candidate, base);
    const bothAbsolute = /^[a-z][a-z\d+.-]*:\/\//i.test(stored) && /^[a-z][a-z\d+.-]*:\/\//i.test(candidate);
    if (bothAbsolute) {
      return a.origin === b.origin && a.pathname === b.pathname ? 0.8 : 0;
    }
    return a.pathname === b.pathname ? 0.8 : 0;
  } catch {
    return compareText(stored, candidate);
  }
}

function isVisible(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function getTestId(el: Element): string | null {
  return el.getAttribute('data-testid') || el.getAttribute('data-test-id') || el.getAttribute('data-qa');
}

function getCandidateValue(el: HTMLElement, signal: string): string | null {
  switch (signal) {
    case 'textContent':
      return getCleanText(el) ?? (el.textContent?.trim().slice(0, 200) || null);
    case 'ariaLabel':
      return el.getAttribute('aria-label');
    case 'dataTestId':
      return getTestId(el);
    case 'name':
      return el.getAttribute('name');
    case 'placeholder':
      return el.getAttribute('placeholder');
    case 'role':
      return el.getAttribute('role') || el.tagName?.toLowerCase() || null;
    case 'href':
      return el.tagName?.toUpperCase() === 'A' ? (el as HTMLAnchorElement).href || el.getAttribute('href') : null;
    default:
      return null;
  }
}

function scoreCssSelector(selector: string | undefined, candidate: Element): number {
  if (!selector) return 0;
  try {
    const root = candidate.ownerDocument ?? document;
    return root.querySelector(selector) === candidate ? 1 : 0;
  } catch {
    return 0;
  }
}

function scoreCandidate(
  meta: ElementMeta,
  candidate: HTMLElement,
): { score: number; matchDetails: Record<string, number> } {
  const activeSignals: { key: string; weight: number }[] = [];

  for (const [key, weight] of Object.entries(WEIGHTS)) {
    if (key === 'cssSelector') {
      if (meta.cssSelector) activeSignals.push({ key, weight });
      continue;
    }
    const storedValue = meta[key as keyof ElementMeta];
    if (storedValue != null && storedValue !== '') {
      activeSignals.push({ key, weight });
    }
  }

  if (activeSignals.length === 0) {
    return { score: 0, matchDetails: {} };
  }

  const totalWeight = activeSignals.reduce((sum, s) => sum + s.weight, 0);
  const matchDetails: Record<string, number> = {};
  let score = 0;

  for (const { key, weight } of activeSignals) {
    const normalizedWeight = weight / totalWeight;
    let signalScore = 0;

    if (key === 'cssSelector') {
      signalScore = scoreCssSelector(meta.cssSelector, candidate);
    } else {
      const storedValue = meta[key as keyof ElementMeta] as string;
      const candidateValue = getCandidateValue(candidate, key);
      if (candidateValue) {
        signalScore =
          key === 'href' ? compareHref(storedValue, candidateValue) : compareText(storedValue, candidateValue);
      }
    }

    matchDetails[key] = signalScore;
    score += signalScore * normalizedWeight;
  }

  return { score, matchDetails };
}

function scoreFrameHint(hint: FrameHint, frame: HTMLElement, siblingIndex: number): number {
  const signals: { weight: number; score: number }[] = [];

  if (hint.id) {
    signals.push({ weight: FRAME_WEIGHTS.id, score: frame.getAttribute('id') === hint.id ? 1 : 0 });
  }
  if (hint.dataTestId) {
    const candidate = getTestId(frame);
    signals.push({ weight: FRAME_WEIGHTS.dataTestId, score: candidate ? compareText(hint.dataTestId, candidate) : 0 });
  }
  if (hint.name) {
    const candidate = frame.getAttribute('name');
    signals.push({ weight: FRAME_WEIGHTS.name, score: candidate ? compareText(hint.name, candidate) : 0 });
  }
  if (hint.src) {
    signals.push({ weight: FRAME_WEIGHTS.src, score: compareFrameSrc(hint.src, frame) });
  }
  if (hint.cssSelector) {
    signals.push({ weight: FRAME_WEIGHTS.cssSelector, score: scoreCssSelector(hint.cssSelector, frame) });
  }
  if (hint.title) {
    const candidate = frame.getAttribute('title') || frame.getAttribute('aria-label');
    signals.push({ weight: FRAME_WEIGHTS.title, score: candidate ? compareText(hint.title, candidate) : 0 });
  }

  if (signals.length === 0) {
    return hint.index === undefined || hint.index === siblingIndex ? 0.6 : 0.3;
  }

  const totalWeight = signals.reduce((sum, item) => sum + item.weight, 0);
  const base = signals.reduce((sum, item) => sum + (item.score * item.weight) / totalWeight, 0);
  const indexBonus = hint.index !== undefined && hint.index === siblingIndex ? 0.02 : 0;
  return Math.min(1, base + indexBonus);
}

function collectFramesInRoot(root: Document | ShadowRoot): HTMLElement[] {
  const found: HTMLElement[] = [...root.querySelectorAll<HTMLElement>(FRAME_SELECTOR)];
  for (const host of root.querySelectorAll('*')) {
    if (host.shadowRoot) {
      found.push(...collectFramesInRoot(host.shadowRoot));
    }
  }
  return found;
}

function safeContentDocument(frame: HTMLElement): Document | null {
  try {
    const doc = (frame as HTMLIFrameElement).contentDocument;
    return doc && typeof doc.querySelectorAll === 'function' ? doc : null;
  } catch {
    return null;
  }
}

function collectSubframeScopes(
  doc: Document,
  ancestors: HTMLElement[] = [],
  indices: number[] = [],
  seen = new Set<Document>([doc]),
): FrameScope[] {
  if (ancestors.length >= MAX_FRAME_DEPTH) return [];
  const scopes: FrameScope[] = [];
  const frames = collectFramesInRoot(doc);

  frames.forEach((frame, index) => {
    if (frame.closest('[data-mimik-ignore]') || !isVisible(frame)) return;
    const childDoc = safeContentDocument(frame);
    if (!childDoc || seen.has(childDoc)) return;
    seen.add(childDoc);
    const nextFrames = [...ancestors, frame];
    const nextIndices = [...indices, index];
    scopes.push({ doc: childDoc, frames: nextFrames, indices: nextIndices });
    scopes.push(...collectSubframeScopes(childDoc, nextFrames, nextIndices, seen));
  });

  return scopes;
}

function findInDocument(meta: ElementMeta, doc: Document): FindResult {
  const candidates = doc.querySelectorAll<HTMLElement>(meta.tag ?? '*');
  let bestResult: FindResult = { element: null, score: 0, matchDetails: {} };

  for (const candidate of candidates) {
    if (candidate.closest('[data-mimik-ignore]') || !isVisible(candidate)) continue;

    const { score, matchDetails } = scoreCandidate(meta, candidate);
    if (score > bestResult.score) {
      bestResult = { element: candidate, score, matchDetails };
    }
  }

  if (bestResult.score < THRESHOLD) {
    return { element: null, score: bestResult.score, matchDetails: bestResult.matchDetails };
  }

  return bestResult;
}

function exactPathScore(targetPath: FrameHint[], scope: FrameScope): number | null {
  if (scope.frames.length !== targetPath.length) return null;
  let total = 0;
  for (let i = 0; i < targetPath.length; i++) {
    const levelScore = scoreFrameHint(targetPath[i]!, scope.frames[i]!, scope.indices[i]!);
    if (levelScore < MIN_FRAME_LEVEL_SCORE) return null;
    total += levelScore;
  }
  return total / targetPath.length;
}

function pickBestAcrossScopes(meta: ElementMeta, scoredScopes: { scope: FrameScope; pathScore: number }[]): FindResult {
  let bestResult: FindResult = { element: null, score: 0, matchDetails: {} };
  let bestCombined = -1;

  for (const { scope, pathScore } of scoredScopes) {
    const res = findInDocument(meta, scope.doc);
    if (!res.element) {
      if (bestResult.element === null && res.score > bestResult.score) {
        bestResult = res;
      }
      continue;
    }
    const combined = res.score * 0.85 + pathScore * 0.15;
    if (combined > bestCombined) {
      bestCombined = combined;
      bestResult = res;
    }
  }

  return bestResult;
}

function findElement(meta: ElementMeta, rootDoc: Document = document): FindResult {
  const targetPath = meta.framePath;

  if (targetPath === undefined) {
    const topResult = findInDocument(meta, rootDoc);
    if (topResult.element) return topResult;

    const subScopes = collectSubframeScopes(rootDoc).map((scope) => ({ scope, pathScore: 1 }));
    if (subScopes.length === 0) return topResult;
    const subResult = pickBestAcrossScopes(meta, subScopes);
    return subResult.element ? subResult : topResult;
  }

  if (targetPath.length === 0) {
    return findInDocument(meta, rootDoc);
  }

  const subScopes = collectSubframeScopes(rootDoc);
  if (subScopes.length === 0) {
    return { element: null, score: 0, matchDetails: {} };
  }

  const exactScopes = subScopes
    .map((scope) => ({ scope, pathScore: exactPathScore(targetPath, scope) }))
    .filter((entry): entry is { scope: FrameScope; pathScore: number } => entry.pathScore !== null);

  if (exactScopes.length > 0) {
    const exactMatch = pickBestAcrossScopes(meta, exactScopes);
    if (exactMatch.element) return exactMatch;
  }

  const leafHint = targetPath[targetPath.length - 1]!;
  const leafScopes = subScopes
    .map((scope) => ({
      scope,
      pathScore: scoreFrameHint(
        leafHint,
        scope.frames[scope.frames.length - 1]!,
        scope.indices[scope.indices.length - 1]!,
      ),
    }))
    .filter((entry) => entry.pathScore >= MIN_FRAME_LEAF_SCORE);

  if (leafScopes.length > 0) {
    return pickBestAcrossScopes(meta, leafScopes);
  }

  return { element: null, score: 0, matchDetails: {} };
}

export { compareText, findElement, isVisible, scoreCandidate, THRESHOLD, WEIGHTS };
