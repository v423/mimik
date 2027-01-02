// @vitest-environment happy-dom
import { render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { BLOCKED_KEY, MANUAL_KEY, SESSION_KEY, STEP_KEY } from '@/core/guideme/session';
import type { ElementMeta, Step } from '@/core/guides/types';
import { sendMessage } from '@/lib/messaging';
import { GuideMeController } from '../content';
import { GuideMeMarker } from '../GuideMeMarker';
import { shouldNavigateGuideMeTab } from '../tab-navigation';
import { targetRectInWindow } from '../target-rect';

const { showSpy } = vi.hoisted(() => ({ showSpy: vi.fn() }));

vi.mock('@/lib/messaging', () => ({ sendMessage: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../guide-me-overlay', () => ({
  GuideMeOverlay: class {
    show = showSpy;
    destroy() {}
  },
}));

function makeBox<T extends HTMLElement>(el: T, box = { left: 20, top: 30, width: 100, height: 32 }): T {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      ...box,
      x: box.left,
      y: box.top,
      right: box.left + box.width,
      bottom: box.top + box.height,
    }),
  });
  return el;
}

function createNestedIframe(
  parentDoc: Document,
  parentWin: Window,
  attrs: { id?: string; src?: string; left: number; top: number; width?: number; offsetWidth?: number },
) {
  const frame = parentDoc.createElement('iframe');
  if (attrs.id) frame.id = attrs.id;
  if (attrs.src) frame.setAttribute('src', attrs.src);
  const width = attrs.width ?? 400;
  makeBox(frame, { left: attrs.left, top: attrs.top, width, height: 300 });
  Object.defineProperty(frame, 'offsetWidth', { configurable: true, value: attrs.offsetWidth ?? width });
  frame.style.border = '0';

  const childDoc = parentDoc.implementation.createHTMLDocument(attrs.id ?? 'child');
  const listeners = new Map<string, Set<EventListener>>();
  const childWin = {
    parent: parentWin,
    top: window.top,
    frameElement: frame,
    document: childDoc,
    addEventListener: (type: string, fn: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchScroll: () => {
      for (const fn of listeners.get('scroll') ?? []) fn(new Event('scroll'));
    },
  } as unknown as Window & { dispatchScroll: () => void };

  Object.defineProperty(childDoc, 'defaultView', { configurable: true, value: childWin });
  Object.defineProperty(frame, 'contentDocument', { configurable: true, value: childDoc });
  Object.defineProperty(frame, 'contentWindow', { configurable: true, value: childWin });
  parentDoc.body.appendChild(frame);
  return { frame, doc: childDoc, win: childWin };
}

function makeStep(overrides: Partial<Step> & { elementMeta: ElementMeta }): Step {
  return {
    id: 'step-iframe',
    guideId: 'guide-1',
    index: 1,
    description: '修改收货人姓名',
    action: 'input',
    url: 'https://admin.example.com/orders/123',
    timestamp: 0,
    ...overrides,
  };
}

const baseMeta: ElementMeta = {
  tag: 'input',
  cssSelector: '#recipient-name',
  textContent: null,
  ariaLabel: '收货人姓名',
  placeholder: '请输入收货人',
  altText: null,
  name: 'recipientName',
  role: 'input',
  href: null,
  inputType: 'text',
  dataTestId: 'recipient-input',
  rect: { x: 0, y: 0, width: 120, height: 32 },
  devicePixelRatio: 1,
};

describe('GuideMe multi-level iframe and dynamic popup playback', () => {
  let controller: GuideMeController | null = null;

  beforeEach(async () => {
    vi.clearAllMocks();
    const happy = (window as unknown as { happyDOM?: { settings: { disableIframePageLoading: boolean } } }).happyDOM;
    if (happy) happy.settings.disableIframePageLoading = true;
    await fakeBrowser.storage.local.clear();
    document.body.innerHTML = '';
    Object.defineProperty(window, 'self', { configurable: true, value: window });
    Object.defineProperty(window, 'top', { configurable: true, value: window });
    Object.defineProperty(window, 'parent', { configurable: true, value: window });
  });

  afterEach(() => {
    controller?.dispose();
    controller = null;
    document.body.innerHTML = '';
  });

  it('attaches immediately when a dynamic nested iframe popup mounts and advances on Enter before popup removal', async () => {
    const outer = createNestedIframe(document, window, {
      id: 'order-frame',
      src: 'https://admin.example.com/orders/panel',
      left: 100,
      top: 50,
    });

    const decoy = makeBox(document.createElement('input'));
    decoy.id = 'recipient-name';
    decoy.setAttribute('aria-label', '收货人姓名');
    decoy.setAttribute('placeholder', '请输入收货人');
    document.body.appendChild(decoy);

    const step = makeStep({
      index: 1,
      elementMeta: {
        ...baseMeta,
        framePath: [
          { id: 'order-frame', src: 'https://admin.example.com/orders/panel' },
          { id: 'edit-user-modal', src: 'https://admin.example.com/modals/edit-user' },
        ],
      },
    });

    await fakeBrowser.storage.local.set({
      [SESSION_KEY]: { guideId: 'guide-1', activeStepIndex: 1, totalSteps: 3, active: true },
      [STEP_KEY]: step,
      [MANUAL_KEY]: false,
    });

    controller = new GuideMeController();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(showSpy).not.toHaveBeenCalled();

    const modal = createNestedIframe(outer.doc, outer.win, {
      id: 'edit-user-modal',
      src: 'https://admin.example.com/modals/edit-user?orderId=123',
      left: 200,
      top: 120,
    });
    const modalInput = makeBox(modal.doc.createElement('input'), { left: 24, top: 36, width: 180, height: 32 });
    modalInput.id = 'recipient-name';
    modalInput.setAttribute('aria-label', '收货人姓名');
    modalInput.setAttribute('placeholder', '请输入收货人');
    modalInput.setAttribute('data-testid', 'recipient-input');
    modal.doc.body.appendChild(modalInput);

    modal.frame.dispatchEvent(new Event('load'));
    await vi.waitFor(() => expect(showSpy).toHaveBeenCalledWith('修改收货人姓名', 2, modalInput));

    modalInput.value = '李四';
    modalInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    modal.frame.remove();

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith('guideMeStepCompleted', { stepIndex: 1 });
  });

  it('translates GuideMeMarker coordinates through nested scaled iframes and updates on inner iframe scroll', () => {
    const outer = createNestedIframe(document, window, {
      id: 'outer',
      left: 100,
      top: 60,
      width: 400,
      offsetWidth: 800,
    });
    const inner = createNestedIframe(outer.doc, outer.win, {
      id: 'inner',
      left: 40,
      top: 20,
    });

    let buttonTop = 30;
    const button = inner.doc.createElement('button');
    Object.defineProperty(button, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        left: 10,
        top: buttonTop,
        x: 10,
        y: buttonTop,
        width: 80,
        height: 40,
        right: 90,
        bottom: buttonTop + 40,
      }),
    });
    inner.doc.body.appendChild(button);

    expect(targetRectInWindow(button, window)).toEqual({
      left: 125,
      top: 85,
      right: 165,
      bottom: 105,
      width: 40,
      height: 20,
    });

    const { container, unmount } = render(<GuideMeMarker target={button} description="点击保存" number={3} />);
    const highlight = container.firstElementChild as HTMLElement;
    expect(highlight.style.left).toBe('119px');
    expect(highlight.style.top).toBe('79px');
    expect(highlight.style.width).toBe('52px');
    expect(highlight.style.height).toBe('32px');

    buttonTop = 70;
    inner.win.dispatchScroll();
    expect(highlight.style.top).toBe('99px');
    unmount();
  });

  it('activates inside a cross-origin iframe root when parent document is inaccessible', async () => {
    const crossOriginParent = {} as Window;
    Object.defineProperty(crossOriginParent, 'document', {
      get() {
        throw new DOMException('Blocked cross-origin access', 'SecurityError');
      },
    });
    Object.defineProperty(crossOriginParent, 'parent', { configurable: true, value: crossOriginParent });

    Object.defineProperty(window, 'top', { configurable: true, value: crossOriginParent });
    Object.defineProperty(window, 'parent', { configurable: true, value: crossOriginParent });
    window.location.href = 'https://crm.other.example.com/modals/edit-user?id=99';

    const saveBtn = makeBox(document.createElement('button'));
    saveBtn.id = 'save-cross-origin';
    saveBtn.textContent = '保存用户信息';
    document.body.appendChild(saveBtn);

    const step = makeStep({
      index: 2,
      action: 'click',
      description: '点击保存用户信息',
      elementMeta: {
        ...baseMeta,
        tag: 'button',
        cssSelector: '#save-cross-origin',
        textContent: '保存用户信息',
        ariaLabel: null,
        placeholder: null,
        dataTestId: null,
        role: 'button',
        framePath: [{ src: 'https://crm.other.example.com/modals/edit-user?id=1' }],
      },
    });

    await fakeBrowser.storage.local.set({
      [SESSION_KEY]: { guideId: 'guide-1', activeStepIndex: 2, totalSteps: 3, active: true },
      [STEP_KEY]: step,
      [MANUAL_KEY]: false,
      [BLOCKED_KEY]: 2,
    });

    controller = new GuideMeController();
    await vi.waitFor(() => expect(showSpy).toHaveBeenCalledWith('点击保存用户信息', 3, saveBtn));

    await vi.waitFor(async () => {
      const stored = await fakeBrowser.storage.local.get([BLOCKED_KEY]);
      expect(stored[BLOCKED_KEY] ?? null).toBeNull();
    });

    saveBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(sendMessage).toHaveBeenCalledWith('guideMeStepCompleted', { stepIndex: 2 });
  });
});

describe('shouldNavigateGuideMeTab prevents whole-page redirects to iframe URLs', () => {
  it('never navigates when the tab is already on the host page URL', () => {
    const step = makeStep({
      url: 'https://admin.example.com/orders/123',
      elementMeta: {
        ...baseMeta,
        framePath: [{ src: 'https://admin.example.com/modals/edit-user' }],
      },
    });
    expect(shouldNavigateGuideMeTab(step, 'https://admin.example.com/orders/123')).toBe(false);
  });

  it('never navigates the whole tab to a subframe internal URL', () => {
    const corruptedStep = makeStep({
      url: 'https://admin.example.com/modals/edit-user?id=456',
      elementMeta: {
        ...baseMeta,
        framePath: [{ src: 'https://admin.example.com/modals/edit-user?id=456' }],
      },
    });
    expect(shouldNavigateGuideMeTab(corruptedStep, 'https://admin.example.com/orders/123')).toBe(false);
  });

  it('still navigates when moving between two distinct top-level host pages', () => {
    const nextHostStep = makeStep({
      url: 'https://admin.example.com/orders/123/audit',
      elementMeta: baseMeta,
    });
    expect(shouldNavigateGuideMeTab(nextHostStep, 'https://admin.example.com/orders/123')).toBe(true);
  });
});
