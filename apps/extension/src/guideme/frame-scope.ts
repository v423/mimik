import type { ElementMeta, FrameHint } from '@/core/guides/types';

const MAX_FRAME_DEPTH = 16;
const FRAME_SELECTOR = 'iframe, frame, object';

export function isSameOriginWithParent(win: Window = window): boolean {
  if (win.self === win.top) return false;
  try {
    return Boolean(win.frameElement && win.parent?.document);
  } catch {
    return false;
  }
}

function getWindowFrameDepth(win: Window = window): number {
  let depth = 0;
  let cursor: Window = win;
  while (cursor.parent && cursor.parent !== cursor && depth < MAX_FRAME_DEPTH) {
    cursor = cursor.parent;
    depth += 1;
  }
  return depth;
}

function sameOriginPath(stored: string, candidate: string): boolean {
  if (stored === candidate) return true;
  try {
    const a = new URL(stored);
    const b = new URL(candidate);
    return a.origin === b.origin && a.pathname === b.pathname;
  } catch {
    return false;
  }
}

export function resolveCrossOriginMeta(meta: ElementMeta, win: Window = window): ElementMeta | null {
  const depth = getWindowFrameDepth(win);
  if (depth === 0) return meta;

  const path = meta.framePath;
  if (!path || path.length < depth) return null;

  const ownHint: FrameHint = path[depth - 1]!;
  if (ownHint.name && win.name && ownHint.name.toLowerCase() !== win.name.toLowerCase()) {
    return null;
  }
  if (ownHint.src && win.location?.href && !sameOriginPath(ownHint.src, win.location.href)) {
    return null;
  }

  return {
    ...meta,
    framePath: path.slice(depth),
  };
}

export function hasCrossOriginCandidateFrame(meta: ElementMeta, rootDoc: Document = document): boolean {
  if (!meta.framePath?.length) return false;
  const checkDoc = (doc: Document, depth: number): boolean => {
    if (depth >= meta.framePath!.length || depth >= MAX_FRAME_DEPTH) return false;
    for (const frame of doc.querySelectorAll<HTMLIFrameElement>(FRAME_SELECTOR)) {
      const rect = frame.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      let childDoc: Document | null = null;
      try {
        childDoc = frame.contentDocument;
      } catch {
        return true;
      }
      if (!childDoc) return true;
      if (checkDoc(childDoc, depth + 1)) return true;
    }
    return false;
  };
  return checkDoc(rootDoc, 0);
}
