import { logger } from '@mimik/core/logger';
import { isRecordableUrl } from '@/capture/recordable-tabs';
import { executeScript } from '@/lib/browser-api/execute-script';
import { getAllFrames } from '@/lib/browser-api/get-all-frames';
import { queryTabs } from '@/lib/browser-api/query-tabs';
import { sendMessageToFrame } from '@/lib/browser-api/send-message-to-frame';
import { sendMessageToTab } from '@/lib/browser-api/send-message-to-tab';
import { TabMessage, type TabMessageType } from '@/lib/tab-messages';

const PROBE_TIMEOUT_MS = 150;

function isInjectableFrameUrl(url?: string): boolean {
  return !url || url === 'about:blank' || url === 'about:srcdoc' || isRecordableUrl(url);
}

function frameDepth(frameId: number, byId: Map<number, { frameId: number; parentFrameId: number }>): number {
  let depth = 0;
  let cursor = byId.get(frameId);
  while (cursor && cursor.parentFrameId >= 0 && depth < 16) {
    depth += 1;
    cursor = byId.get(cursor.parentFrameId);
  }
  return depth;
}

export function isInjectableTab(tab: { url?: string; pendingUrl?: string }): boolean {
  return isRecordableUrl(tab.url || tab.pendingUrl);
}

export async function injectContentScript(tabId: number): Promise<void> {
  try {
    await sendMessageToTab(tabId, { type: TabMessage.PING });
  } catch {
    try {
      await executeScript(tabId, ['/content-scripts/content.js']);
    } catch {}
  }
}

export async function attachCaptureToFrame(
  tabId: number,
  frameId: number,
  guideId: string,
  frameUrl?: string,
): Promise<void> {
  if (!isInjectableFrameUrl(frameUrl)) return;
  sendMessageToTab(tabId, { type: TabMessage.ATTACH_CAPTURE, guideId }).catch(() => {});
  try {
    await sendMessageToFrame(tabId, frameId, { type: TabMessage.ATTACH_CAPTURE, guideId });
  } catch {
    try {
      await executeScript(tabId, ['/content-scripts/content.js'], false, [frameId]);
      await sendMessageToFrame(tabId, frameId, { type: TabMessage.ATTACH_CAPTURE, guideId });
    } catch {}
  }
}

export async function captureNowOnTab(tabId: number): Promise<void> {
  const frames = await getAllFrames(tabId).catch(() => null);
  if (!frames || frames.length <= 1) {
    await sendMessageToTab(tabId, { type: TabMessage.CAPTURE_NOW });
    return;
  }

  const byId = new Map(frames.map((frame) => [frame.frameId, frame]));
  const probe = (frameId: number) =>
    Promise.race([
      sendMessageToFrame(tabId, frameId, { type: TabMessage.GET_CAPTURE_TARGET })
        .then((res) => {
          const priority =
            res && typeof res === 'object' && 'priority' in res && typeof res.priority === 'number' ? res.priority : 0;
          return { frameId, priority, depth: frameDepth(frameId, byId) };
        })
        .catch(() => ({ frameId, priority: 0, depth: 0 })),
      new Promise<{ frameId: number; priority: number; depth: number }>((resolve) =>
        setTimeout(() => resolve({ frameId, priority: 0, depth: 0 }), PROBE_TIMEOUT_MS),
      ),
    ]);

  const results = await Promise.all(frames.map((frame) => probe(frame.frameId)));
  const winner = results
    .filter((entry) => entry.priority > 0)
    .sort((a, b) => b.priority - a.priority || b.depth - a.depth)[0];

  if (winner) {
    await sendMessageToFrame(tabId, winner.frameId, { type: TabMessage.CAPTURE_NOW, targeted: true });
    return;
  }

  await sendMessageToTab(tabId, { type: TabMessage.CAPTURE_NOW });
}

export async function showNotificationOnTab(tabId: number): Promise<void> {
  try {
    await sendMessageToTab(tabId, { type: TabMessage.SHOW_NOTIFICATION });
  } catch (err) {
    logger.warn('showNotificationOnTab failed', err);
  }
}

export async function broadcastAttachCapture(guideId: string): Promise<void> {
  try {
    const tabs = await queryTabs({});
    for (const tab of tabs) {
      if (tab.id && isInjectableTab(tab)) {
        sendMessageToTab(tab.id, { type: TabMessage.ATTACH_CAPTURE, guideId }).catch(() => {});
      }
    }
  } catch (err) {
    logger.warn(' broadcastAttachCapture failed', err);
  }
}

export async function broadcastDismissBlur(): Promise<void> {
  await broadcastBlur(TabMessage.DISMISS_BLUR);
}

export async function broadcastClearBlur(): Promise<void> {
  await broadcastBlur(TabMessage.CLEAR_BLUR);
}

async function broadcastBlur(type: TabMessageType): Promise<void> {
  try {
    const tabs = await queryTabs({});
    for (const tab of tabs) {
      if (tab.id) {
        sendMessageToTab(tab.id, { type }).catch(() => {});
      }
    }
  } catch (err) {
    logger.warn(' broadcastBlur failed', type, err);
  }
}

const FLUSH_TIMEOUT_MS = 1500;

export async function broadcastDetachCaptureAndFlush(): Promise<void> {
  try {
    const tabs = await queryTabs({});
    const sends = tabs
      .filter((tab): tab is typeof tab & { id: number } => tab.id !== undefined)
      .map((tab) => sendMessageToTab(tab.id, { type: TabMessage.DETACH_CAPTURE }).catch(() => {}));
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, FLUSH_TIMEOUT_MS));
    await Promise.race([Promise.allSettled(sends), timeout]);
  } catch (err) {
    logger.warn(' broadcastDetachCaptureAndFlush failed', err);
  }
}

export async function broadcastDetachCapture(): Promise<void> {
  try {
    const tabs = await queryTabs({});
    for (const tab of tabs) {
      if (tab.id) {
        sendMessageToTab(tab.id, { type: TabMessage.DETACH_CAPTURE }).catch(() => {});
      }
    }
  } catch (err) {
    logger.warn(' broadcastDetachCapture failed', err);
  }
}
