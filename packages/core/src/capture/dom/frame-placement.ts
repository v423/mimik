import { getCssSelector } from 'css-selector-generator';
import type { ElementMeta, FrameHint } from '@/core/guides/types';

export interface FramePlacement {
  x: number;
  y: number;
  scale: number;
}

export interface FrameTarget {
  placement: FramePlacement;
  framePath?: FrameHint[];
  resolved: boolean;
}

export const IDENTITY: FramePlacement = { x: 0, y: 0, scale: 1 };

const KEY = 'mimikFramePlacement';
const ANSWER_TIMEOUT_MS = 250;
const RETRY_ASK_MS = 60;
const FRAME_SELECTOR = 'iframe, frame, object';
const MAX_OFFSET_PX = 1e6;
const MIN_SCALE = 1e-3;
const MAX_SCALE = 1e3;
const MAX_FRAME_DEPTH = 16;

interface Ask {
  [KEY]: 'ask';
  id: string;
}

let asked = 0;

function isAsk(data: unknown): data is Ask {
  const msg = data as Partial<Ask> | null;
  return typeof msg === 'object' && msg !== null && msg[KEY] === 'ask' && typeof msg.id === 'string';
}

function isPlausibleOffset(value: unknown): value is number {
  return typeof value === 'number' && Math.abs(value) <= MAX_OFFSET_PX;
}

function isPlausibleScale(value: unknown): value is number {
  return typeof value === 'number' && value >= MIN_SCALE && value <= MAX_SCALE;
}

function sanitizeFrameHint(raw: unknown): FrameHint | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  const strOrNull = (val: unknown) => (typeof val === 'string' ? val : null);
  const hint: FrameHint = {};
  if (typeof item.cssSelector === 'string' && item.cssSelector) hint.cssSelector = item.cssSelector;
  if ('id' in item) hint.id = strOrNull(item.id);
  if ('name' in item) hint.name = strOrNull(item.name);
  if ('title' in item) hint.title = strOrNull(item.title);
  if ('dataTestId' in item) hint.dataTestId = strOrNull(item.dataTestId);
  if ('src' in item) hint.src = strOrNull(item.src);
  if (typeof item.index === 'number' && Number.isInteger(item.index) && item.index >= 0) hint.index = item.index;
  return Object.keys(hint).length > 0 ? hint : null;
}

function readAnswer(data: unknown, id: string): FrameTarget | null {
  const msg = data as Record<string, unknown> | null;
  if (typeof msg !== 'object' || msg === null || msg[KEY] !== 'answer' || msg.id !== id) return null;
  const { x, y, scale } = msg;
  if (!isPlausibleOffset(x) || !isPlausibleOffset(y) || !isPlausibleScale(scale)) return null;
  const rawFrames = Array.isArray(msg.frames) ? msg.frames.slice(0, MAX_FRAME_DEPTH) : [];
  const frames = rawFrames.map(sanitizeFrameHint).filter((item): item is FrameHint => item !== null);
  return {
    placement: { x, y, scale },
    ...(frames.length > 0 ? { framePath: frames } : {}),
    resolved: true,
  };
}

function within(outer: FramePlacement, inner: FramePlacement): FramePlacement {
  return {
    x: outer.x + inner.x * outer.scale,
    y: outer.y + inner.y * outer.scale,
    scale: outer.scale * inner.scale,
  };
}

function isChildOf(win: Window, source: MessageEventSource | null): source is Window {
  return !!source && 'parent' in source && source.parent === win && source !== win;
}

function findFrameInRoot(
  root: Document | ShadowRoot,
  source: Window,
): { frame: HTMLElement; container: Document | ShadowRoot } | null {
  for (const el of root.querySelectorAll<HTMLIFrameElement>(FRAME_SELECTOR)) {
    if (el.contentWindow === source) return { frame: el, container: root };
  }
  for (const host of root.querySelectorAll('*')) {
    const hit = host.shadowRoot && findFrameInRoot(host.shadowRoot, source);
    if (hit) return hit;
  }
  return null;
}

function describeFrame(frame: HTMLElement, container?: Document | ShadowRoot): FrameHint {
  let cssSelector: string | undefined;
  try {
    cssSelector = getCssSelector(frame, { maxCombinations: 50, maxCandidates: 50 });
  } catch {
    cssSelector = frame.tagName?.toLowerCase();
  }
  const root =
    container ??
    (frame.getRootNode?.() instanceof ShadowRoot ? (frame.getRootNode() as ShadowRoot) : frame.ownerDocument);
  const siblings = root ? [...root.querySelectorAll<HTMLElement>(FRAME_SELECTOR)] : [];
  const index = siblings.indexOf(frame);
  const rawSrc =
    'src' in frame && typeof (frame as HTMLIFrameElement).src === 'string'
      ? (frame as HTMLIFrameElement).src
      : frame.getAttribute('src');

  return {
    ...(cssSelector ? { cssSelector } : {}),
    id: frame.getAttribute('id') || null,
    name: frame.getAttribute('name') || null,
    title: frame.getAttribute('title') || frame.getAttribute('aria-label') || null,
    dataTestId:
      frame.getAttribute('data-testid') || frame.getAttribute('data-test-id') || frame.getAttribute('data-qa') || null,
    src: rawSrc || null,
    ...(index >= 0 ? { index } : {}),
  };
}

export function contentBox(frame: HTMLElement): FramePlacement {
  const box = frame.getBoundingClientRect();
  const scale = frame.offsetWidth > 0 && box.width > 0 ? box.width / frame.offsetWidth : 1;
  const style = frame.ownerDocument.defaultView?.getComputedStyle?.(frame);
  const inset = (border?: string, padding?: string) =>
    ((Number.parseFloat(border ?? '') || 0) + (Number.parseFloat(padding ?? '') || 0)) * scale;
  return {
    x: box.left + inset(style?.borderLeftWidth, style?.paddingLeft),
    y: box.top + inset(style?.borderTopWidth, style?.paddingTop),
    scale,
  };
}

function sameOriginFrame(win: Window): HTMLElement | null {
  try {
    const el = win.frameElement as HTMLElement | null | undefined;
    return el && typeof el.getBoundingClientRect === 'function' && el.ownerDocument ? el : null;
  } catch {
    return null;
  }
}

export function measureSameOriginTarget(win: Window = window): FrameTarget | null {
  const parent = win.parent;
  if (!parent || parent === win) return { placement: IDENTITY, resolved: true };

  let cursor: Window | null = win;
  let placement: FramePlacement = IDENTITY;
  const frames: FrameHint[] = [];
  let depth = 0;

  while (cursor && cursor.parent && cursor.parent !== cursor && depth < MAX_FRAME_DEPTH) {
    const frame = sameOriginFrame(cursor);
    if (!frame) return null;
    placement = within(contentBox(frame), placement);
    frames.unshift(describeFrame(frame));
    cursor = frame.ownerDocument.defaultView;
    depth += 1;
  }

  if (!cursor || (cursor.parent && cursor.parent !== cursor)) return null;
  return {
    placement,
    ...(frames.length > 0 ? { framePath: frames } : {}),
    resolved: true,
  };
}

function askParentFrame(win: Window): Promise<FrameTarget> {
  const parent = win.parent;
  if (!parent || parent === win) return Promise.resolve({ placement: IDENTITY, resolved: true });

  const id = `${Date.now().toString(36)}.${++asked}.${Math.random().toString(36).slice(2)}`;
  const payload = { [KEY]: 'ask', id } satisfies Ask;
  return new Promise((resolve) => {
    const settle = (target: FrameTarget) => {
      clearTimeout(timer);
      clearInterval(retry);
      win.removeEventListener('message', onMessage);
      resolve(target);
    };
    const onMessage = (event: MessageEvent) => {
      if (event.source !== parent) return;
      const answer = readAnswer(event.data, id);
      if (answer) settle(answer);
    };
    const timer = setTimeout(() => settle({ placement: IDENTITY, resolved: false }), ANSWER_TIMEOUT_MS);
    win.addEventListener('message', onMessage);
    parent.postMessage(payload, '*');
    const retry = setInterval(() => {
      if (!win.parent || win.parent === win) return;
      parent.postMessage(payload, '*');
    }, RETRY_ASK_MS);
  });
}

export async function resolveFrameTarget(win: Window = window): Promise<FrameTarget> {
  const parent = win.parent;
  if (!parent || parent === win) return { placement: IDENTITY, resolved: true };

  const direct = measureSameOriginTarget(win);
  if (direct) return direct;

  let cursor: Window = win;
  let innerPlacement: FramePlacement = IDENTITY;
  const innerFrames: FrameHint[] = [];
  let depth = 0;

  while (cursor.parent && cursor.parent !== cursor && depth < MAX_FRAME_DEPTH) {
    const frame = sameOriginFrame(cursor);
    if (!frame?.ownerDocument.defaultView) break;
    innerPlacement = within(contentBox(frame), innerPlacement);
    innerFrames.unshift(describeFrame(frame));
    cursor = frame.ownerDocument.defaultView;
    depth += 1;
  }

  const outer = await askParentFrame(cursor);
  if (!outer.resolved && innerFrames.length === 0) return outer;
  const combinedFrames = [...(outer.framePath ?? []), ...innerFrames];
  return {
    placement: within(outer.placement, innerPlacement),
    ...(combinedFrames.length > 0 ? { framePath: combinedFrames } : {}),
    resolved: outer.resolved,
  };
}

export function locateFrame(win: Window = window): Promise<FramePlacement> {
  return resolveFrameTarget(win).then((target) => target.placement);
}

export function answerChildFrames(win: Window = window): () => void {
  const onMessage = (event: MessageEvent) => {
    const ask = event.data;
    const child = event.source;
    if (!isAsk(ask) || !isChildOf(win, child)) return;
    const match = findFrameInRoot(win.document, child);
    if (!match) return;
    const local = contentBox(match.frame);
    const hint = describeFrame(match.frame, match.container);
    void resolveFrameTarget(win).then((own) => {
      child.postMessage(
        {
          [KEY]: 'answer',
          id: ask.id,
          ...within(own.placement, local),
          frames: [...(own.framePath ?? []), hint],
        },
        '*',
      );
    });
  };
  win.addEventListener('message', onMessage);
  return () => win.removeEventListener('message', onMessage);
}

export function placeInTab(meta: ElementMeta, at: FramePlacement, framePath?: FrameHint[]): ElementMeta {
  const hasFrames = Boolean(framePath && framePath.length > 0);
  if (at.x === 0 && at.y === 0 && at.scale === 1 && !hasFrames) return meta;
  const point = (p: { x: number; y: number }) => ({ x: at.x + p.x * at.scale, y: at.y + p.y * at.scale });
  return {
    ...meta,
    rect:
      at.x === 0 && at.y === 0 && at.scale === 1
        ? meta.rect
        : { ...point(meta.rect), width: meta.rect.width * at.scale, height: meta.rect.height * at.scale },
    ...(meta.clickPoint ? { clickPoint: point(meta.clickPoint) } : {}),
    ...(hasFrames ? { framePath } : {}),
  };
}
