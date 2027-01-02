// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CaptureSink, CaptureStepData, FinalizeInputStepData, UpdateInputStepData } from '@/core/capture/sink';
import { HoverRing } from '@/lib/hover-ring';
import { type CaptureHandle, startCapture } from '../handlers';

vi.mock('@/lib/browser-api/local-storage', () => ({
  localStorage: {
    get: vi.fn().mockResolvedValue({ targetColor: '#4F46E5' }),
    set: vi.fn().mockResolvedValue(undefined),
  },
}));

function place<T extends HTMLElement>(tag: string, rect = { x: 20, y: 30, width: 140, height: 36 }): T {
  const el = document.createElement(tag) as T;
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      ...rect,
      left: rect.x,
      top: rect.y,
      right: rect.x + rect.width,
      bottom: rect.y + rect.height,
    }),
  });
  document.body.appendChild(el);
  return el;
}

function trustedClick(el: Element, init: MouseEventInit = {}) {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 30, clientY: 40, ...init });
  Object.defineProperty(event, 'isTrusted', { configurable: true, value: true });
  el.dispatchEvent(event);
  return event;
}

async function settle(turns = 16) {
  for (let i = 0; i < turns; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe('subframe capture: HoverRing, focus captureNow, fast popup typing, and link clicks', () => {
  let handle: CaptureHandle | null = null;
  let captured: CaptureStepData[];
  let updates: UpdateInputStepData[];
  let finalized: FinalizeInputStepData[];

  const parentWindow = {
    postMessage: (ask: { id: string }) => {
      setTimeout(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              mimikFramePlacement: 'answer',
              id: ask.id,
              x: 300,
              y: 200,
              scale: 1,
              frames: [
                { id: 'order-detail-frame', src: 'https://admin.example.com/orders/123/panel', index: 0 },
                { id: 'edit-user-popup', src: 'https://admin.example.com/modals/edit-user', index: 1 },
              ],
            },
            source: parentWindow as unknown as Window,
          }),
        );
      }, 0);
    },
  };

  function createSink(captureDelayMs = 0): CaptureSink {
    return {
      captureStep: async (data) => {
        if (captureDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, captureDelayMs));
        captured.push(data);
        return { stepId: `step-${captured.length}` };
      },
      updateInputStep: async (data) => {
        updates.push(data);
        return { updated: true };
      },
      finalizeInputStep: async (data) => {
        finalized.push(data);
        return { updated: true };
      },
    };
  }

  beforeEach(() => {
    document.body.innerHTML = '';
    captured = [];
    updates = [];
    finalized = [];
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 });
    Object.defineProperty(window, 'parent', { configurable: true, value: parentWindow });
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      setTimeout(() => cb(0), 0);
      return 0;
    });
  });

  afterEach(async () => {
    await handle?.stop();
    handle = null;
    Object.defineProperty(window, 'parent', { configurable: true, value: window });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('shows HoverRing inside a subframe and hides it when leaving the subframe', () => {
    const showSpy = vi.spyOn(HoverRing.prototype, 'show');
    const hideSpy = vi.spyOn(HoverRing.prototype, 'hide');
    handle = startCapture('guide-1', false, createSink());

    const btn = place<HTMLButtonElement>('button');
    btn.textContent = '编辑用户';
    btn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));

    expect(showSpy).toHaveBeenCalledWith(btn);

    btn.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: null }));
    expect(hideSpy).toHaveBeenCalled();
  });

  it('reports subframe focus priority and captures the focused element on manual captureNow', async () => {
    handle = startCapture('guide-1', false, createSink());
    const input = place<HTMLInputElement>('input', { x: 40, y: 50, width: 160, height: 32 });
    input.type = 'text';
    input.id = 'mobile-phone';
    input.focus();

    expect(handle.captureTargetPriority()).toBe(2);

    handle.captureNow();
    await settle();

    expect(captured).toHaveLength(1);
    expect(captured[0]?.elementMeta).toMatchObject({
      tag: 'input',
      rect: { x: 340, y: 250, width: 160, height: 32 },
      framePath: [
        { id: 'order-detail-frame', src: 'https://admin.example.com/orders/123/panel', index: 0 },
        { id: 'edit-user-popup', src: 'https://admin.example.com/modals/edit-user', index: 1 },
      ],
    });
  });

  it('buffers fast typing while captureStep is in flight and flushes finalize synchronously on popup close', async () => {
    handle = startCapture('guide-1', false, createSink(30));
    const input = place<HTMLInputElement>('input', { x: 25, y: 35, width: 180, height: 32 });
    input.type = 'text';
    input.setAttribute('aria-label', '姓名');

    trustedClick(input);
    input.value = '张三';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    await new Promise((resolve) => setTimeout(resolve, 60));
    await settle();

    expect(captured).toHaveLength(1);
    expect(updates.at(-1)).toMatchObject({ inputValue: '张三' });

    Object.defineProperty(window, 'parent', {
      configurable: true,
      value: { postMessage: () => {} },
    });
    input.remove();

    handle.flushImmediate();
    expect(finalized).toHaveLength(1);
    expect(finalized[0]).toMatchObject({
      stepId: 'step-1',
      typed: true,
      elementMeta: {
        rect: { x: 325, y: 235, width: 180, height: 32 },
        framePath: [
          { id: 'order-detail-frame', src: 'https://admin.example.com/orders/123/panel', index: 0 },
          { id: 'edit-user-popup', src: 'https://admin.example.com/modals/edit-user', index: 1 },
        ],
      },
    });
  });

  it('replays SPA anchor clicks inside a subframe without forcing full-frame navigation when preventDefault is called', async () => {
    handle = startCapture('guide-1', false, createSink());
    const startHref = window.location.href;
    const link = place<HTMLAnchorElement>('a');
    link.href = 'https://admin.example.com/modals/user-tab-2';
    link.textContent = '更多资料';
    let handledBySpa = false;
    link.addEventListener('click', (e) => {
      e.preventDefault();
      handledBySpa = true;
    });

    trustedClick(link);
    await settle();

    expect(captured).toHaveLength(1);
    expect(handledBySpa).toBe(true);
    expect(window.location.href).toBe(startHref);
  });
});
