import { beforeEach, describe, expect, it, vi } from 'vitest';

const executeScript = vi.fn();
const getAllFrames = vi.fn();
const queryTabs = vi.fn();
const sendMessageToFrame = vi.fn();
const sendMessageToTab = vi.fn();

vi.mock('@/lib/browser-api/execute-script', () => ({
  executeScript: (...args: unknown[]) => executeScript(...args),
}));
vi.mock('@/lib/browser-api/get-all-frames', () => ({
  getAllFrames: (...args: unknown[]) => getAllFrames(...args),
}));
vi.mock('@/lib/browser-api/query-tabs', () => ({ queryTabs: (...args: unknown[]) => queryTabs(...args) }));
vi.mock('@/lib/browser-api/send-message-to-frame', () => ({
  sendMessageToFrame: (...args: unknown[]) => sendMessageToFrame(...args),
}));
vi.mock('@/lib/browser-api/send-message-to-tab', () => ({
  sendMessageToTab: (tabId: number, msg: unknown) => sendMessageToTab(tabId, msg),
}));

vi.mock('@mimik/core/logger', () => ({ logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import {
  attachCaptureToFrame,
  broadcastClearBlur,
  broadcastDetachCaptureAndFlush,
  broadcastDismissBlur,
  captureNowOnTab,
  isInjectableTab,
} from '../tab-manager';

function typesSent(): string[] {
  return sendMessageToTab.mock.calls.map(([, msg]) => (msg as { type: string }).type);
}

beforeEach(() => {
  vi.clearAllMocks();
  queryTabs.mockResolvedValue([
    { id: 1, url: 'https://a.test' },
    { id: 2, url: 'https://b.test' },
  ]);
  sendMessageToTab.mockResolvedValue(undefined);
});

describe('blur broadcasts', () => {
  it('dismiss asks every tab to close the overlay and keep the masks', async () => {
    await broadcastDismissBlur();
    expect(typesSent()).toEqual(['DISMISS_BLUR', 'DISMISS_BLUR']);
  });

  it('clear asks every tab to remove the masks', async () => {
    await broadcastClearBlur();
    expect(typesSent()).toEqual(['CLEAR_BLUR', 'CLEAR_BLUR']);
  });
});

describe('broadcastDetachCaptureAndFlush', () => {
  it('waits for every tab to answer before resolving', async () => {
    let answered = 0;
    sendMessageToTab.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => {
            answered++;
            resolve(undefined);
          }, 5);
        }),
    );

    await broadcastDetachCaptureAndFlush();

    expect(answered).toBe(2);
    expect(typesSent()).toEqual(['DETACH_CAPTURE', 'DETACH_CAPTURE']);
  });

  it('resolves even when a tab never answers', async () => {
    sendMessageToTab.mockImplementation(() => new Promise(() => {}));
    await expect(broadcastDetachCaptureAndFlush()).resolves.toBeUndefined();
  });

  it('resolves when a tab rejects', async () => {
    sendMessageToTab.mockRejectedValue(new Error('no receiving end'));
    await expect(broadcastDetachCaptureAndFlush()).resolves.toBeUndefined();
  });
});

describe('isInjectableTab', () => {
  it.each([
    ['https://example.com', true],
    ['http://localhost:3000', true],
    ['chrome://extensions', false],
    ['chrome-extension://abc/fullview.html', false],
    ['about:blank', false],
    ['https://chrome.google.com/webstore/detail/abc', false],
    ['https://chromewebstore.google.com/detail/abc', false],
    ['', false],
  ])('%s → %s', (url, expected) => {
    expect(isInjectableTab({ url })).toBe(expected);
  });
});

describe('attachCaptureToFrame', () => {
  it('injects the content script into a newly mounted subframe when initial ATTACH_CAPTURE rejects', async () => {
    sendMessageToFrame.mockRejectedValueOnce(new Error('no receiving end')).mockResolvedValueOnce({ started: true });
    executeScript.mockResolvedValue(undefined);

    await attachCaptureToFrame(10, 7, 'guide-42', 'https://admin.example.com/modals/edit-user');

    expect(executeScript).toHaveBeenCalledWith(10, ['/content-scripts/content.js'], false, [7]);
    expect(sendMessageToFrame).toHaveBeenNthCalledWith(2, 10, 7, { type: 'ATTACH_CAPTURE', guideId: 'guide-42' });
  });
});

describe('captureNowOnTab', () => {
  it('routes CAPTURE_NOW exclusively to the deepest focused or hovered subframe', async () => {
    getAllFrames.mockResolvedValue([
      { frameId: 0, parentFrameId: -1, url: 'https://admin.example.com/orders/1' },
      { frameId: 4, parentFrameId: 0, url: 'https://admin.example.com/orders/panel' },
      { frameId: 9, parentFrameId: 4, url: 'https://admin.example.com/modals/edit-user' },
    ]);
    sendMessageToFrame.mockImplementation((_tabId: number, frameId: number, msg: { type: string }) => {
      if (msg.type === 'GET_CAPTURE_TARGET') {
        if (frameId === 0) return Promise.resolve({ priority: 0 });
        if (frameId === 4) return Promise.resolve({ priority: 0 });
        if (frameId === 9) return Promise.resolve({ priority: 2 });
      }
      return Promise.resolve({ queued: true });
    });

    await captureNowOnTab(10);

    expect(sendMessageToFrame).toHaveBeenCalledWith(10, 9, { type: 'CAPTURE_NOW', targeted: true });
    expect(sendMessageToTab).not.toHaveBeenCalled();
  });
});
