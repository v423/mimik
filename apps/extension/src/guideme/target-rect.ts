import { contentBox } from '@/core/capture/dom/frame-placement';

export interface ViewportRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

const MAX_FRAME_DEPTH = 16;

function parentFrameElement(win: Window): HTMLElement | null {
  try {
    const el = win.frameElement as HTMLElement | null | undefined;
    return el && typeof el.getBoundingClientRect === 'function' && el.ownerDocument ? el : null;
  } catch {
    return null;
  }
}

export function targetRectInWindow(target: HTMLElement, hostWin: Window = window): ViewportRect {
  const base = target.getBoundingClientRect();
  let left = base.left;
  let top = base.top;
  let width = base.width;
  let height = base.height;

  let cursor: Window | null = target.ownerDocument?.defaultView ?? null;
  let depth = 0;

  while (cursor && cursor !== hostWin && depth < MAX_FRAME_DEPTH) {
    const frame = parentFrameElement(cursor);
    if (!frame) break;
    const box = contentBox(frame);
    left = box.x + left * box.scale;
    top = box.y + top * box.scale;
    width *= box.scale;
    height *= box.scale;
    cursor = frame.ownerDocument.defaultView;
    depth += 1;
  }

  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
  };
}

export function ancestorWindows(target: HTMLElement, hostWin: Window = window): Window[] {
  const windows: Window[] = [];
  const seen = new Set<Window>();
  let cursor: Window | null = target.ownerDocument?.defaultView ?? hostWin;
  let depth = 0;

  while (cursor && !seen.has(cursor) && depth < MAX_FRAME_DEPTH) {
    seen.add(cursor);
    windows.push(cursor);
    if (cursor === hostWin) break;
    const frame = parentFrameElement(cursor);
    cursor = frame?.ownerDocument.defaultView ?? null;
    depth += 1;
  }

  if (!seen.has(hostWin)) windows.push(hostWin);
  return windows;
}
