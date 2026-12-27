import { logger } from '@mimik/core/logger';
import { browser } from '#imports';
import { findElement } from '@/core/guideme/finder';
import type { GuideMeSession } from '@/core/guideme/session';
import { BLOCKED_KEY, MANUAL_KEY, SESSION_KEY, STEP_KEY } from '@/core/guideme/session';
import type { Step } from '@/core/guides/types';
import { sendMessage } from '@/lib/messaging';
import { hasCrossOriginCandidateFrame, isSameOriginWithParent, resolveCrossOriginMeta } from './frame-scope';
import { GuideMeOverlay } from './guide-me-overlay';

const MAX_RETRIES = 5;
const RETRY_INTERVAL_MS = 1000;
const FRAME_TAGS = new Set(['IFRAME', 'FRAME', 'OBJECT']);

function isElementNode(value: unknown): value is HTMLElement {
  return typeof value === 'object' && value !== null && (value as Node).nodeType === Node.ELEMENT_NODE;
}

function isNodeLike(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && typeof (value as Node).nodeType === 'number';
}

export class GuideMeController {
  private overlay: GuideMeOverlay | null = null;
  private storageListener: ((changes: Record<string, { newValue?: unknown }>) => void) | null = null;
  private cleanupAction: (() => void) | null = null;
  private currentStepIndex = -1;
  private completedStepIndex = -1;
  private watchTimer: ReturnType<typeof setInterval> | null = null;
  private watchCleanups: (() => void)[] = [];

  constructor() {
    if (window.self !== window.top && isSameOriginWithParent()) return;
    this.storageListener = (changes) => {
      if (changes[SESSION_KEY] || changes[STEP_KEY]) {
        this.onStorageChange();
      }
    };
    browser.storage.local.onChanged.addListener(this.storageListener);
    this.checkForActiveSession();
  }

  dispose() {
    if (this.storageListener) {
      browser.storage.local.onChanged.removeListener(this.storageListener);
      this.storageListener = null;
    }
    this.stopWatching();
    this.removeActionDetection();
    this.destroyOverlay();
  }

  private async checkForActiveSession() {
    const data = await browser.storage.local.get([SESSION_KEY, STEP_KEY, MANUAL_KEY]);
    const session = data[SESSION_KEY] as GuideMeSession | null;
    const step = data[STEP_KEY] as Step | null;
    if (session?.active && step) {
      this.showStep(step, session.activeStepIndex, data[MANUAL_KEY] === true);
    }
  }

  private async onStorageChange() {
    const data = await browser.storage.local.get([SESSION_KEY, STEP_KEY, MANUAL_KEY]);
    const session = data[SESSION_KEY] as GuideMeSession | null;
    const step = data[STEP_KEY] as Step | null;

    if (!session?.active || !step) {
      this.stopWatching();
      this.removeActionDetection();
      this.destroyOverlay();
      return;
    }

    this.showStep(step, session.activeStepIndex, data[MANUAL_KEY] === true);
  }

  private showStep(step: Step, stepIndex: number, requiresManual: boolean) {
    this.removeActionDetection();
    this.destroyOverlay();
    this.stopWatching();
    this.currentStepIndex = stepIndex;
    this.completedStepIndex = -1;

    const isTop = window.self === window.top;
    const rawMeta = step.elementMeta;
    if (!rawMeta || requiresManual) {
      if (isTop) this.setBlocked(stepIndex);
      return;
    }

    const localMeta = resolveCrossOriginMeta(rawMeta);
    if (!localMeta) return;

    let attempts = 0;
    const attach = (counted: boolean) => {
      if (this.overlay) return;
      const { element } = findElement(localMeta, document);
      if (!element) {
        if (!counted) return;
        attempts += 1;
        if (attempts === MAX_RETRIES && isTop && !hasCrossOriginCandidateFrame(localMeta, document)) {
          this.setBlocked(stepIndex);
        }
        return;
      }
      this.stopWatching();
      this.setBlocked(null);
      this.overlay = new GuideMeOverlay();
      this.overlay.show(step.description, stepIndex + 1, element);
      this.setupActionDetection(step, element);
    };

    attach(true);
    if (!this.overlay) {
      this.watchTimer = setInterval(() => attach(true), RETRY_INTERVAL_MS);
      this.watchDynamicFrames(() => attach(false));
    }
  }

  private watchDynamicFrames(onPoke: () => void) {
    const observedDocs = new Set<Document>();
    const observedFrames = new Set<Element>();

    const bindFrame = (frame: Element) => {
      if (observedFrames.has(frame)) return;
      observedFrames.add(frame);
      const onLoad = () => {
        tryObserveFrameContent(frame);
        onPoke();
      };
      frame.addEventListener('load', onLoad);
      this.watchCleanups.push(() => frame.removeEventListener('load', onLoad));
      tryObserveFrameContent(frame);
    };

    const tryObserveFrameContent = (frame: Element) => {
      try {
        const childDoc = (frame as HTMLIFrameElement).contentDocument;
        if (childDoc) observeDoc(childDoc);
      } catch {}
    };

    const observeDoc = (doc: Document) => {
      if (observedDocs.has(doc)) return;
      observedDocs.add(doc);

      const win = doc.defaultView;
      if (win?.addEventListener) {
        const onWinLoad = (e: Event) => {
          if (isElementNode(e.target) && FRAME_TAGS.has(e.target.tagName.toUpperCase())) {
            bindFrame(e.target);
            onPoke();
          }
        };
        win.addEventListener('load', onWinLoad, true);
        this.watchCleanups.push(() => win.removeEventListener('load', onWinLoad, true));
      }

      for (const frame of doc.querySelectorAll('iframe, frame, object')) {
        bindFrame(frame);
      }

      const root = doc.documentElement ?? doc.body;
      if (!root) return;
      const observer = new MutationObserver((records) => {
        let sawFrame = false;
        for (const record of records) {
          for (const added of record.addedNodes) {
            if (!isElementNode(added)) continue;
            if (FRAME_TAGS.has(added.tagName.toUpperCase())) {
              bindFrame(added);
              sawFrame = true;
            }
            for (const inner of added.querySelectorAll('iframe, frame, object')) {
              bindFrame(inner);
              sawFrame = true;
            }
          }
        }
        if (sawFrame) onPoke();
      });
      observer.observe(root, { childList: true, subtree: true });
      this.watchCleanups.push(() => observer.disconnect());
    };

    observeDoc(document);
  }

  private setBlocked(stepIndex: number | null) {
    browser.storage.local
      .set({ [BLOCKED_KEY]: stepIndex })
      .catch((err) => logger.warn('Failed to flag guide me roadblock', err));
  }

  private stopWatching() {
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = null;
    for (const stop of this.watchCleanups.splice(0)) stop();
  }

  private setupActionDetection(step: Step, target: HTMLElement) {
    if (step.action === 'input') {
      const host = target.closest('[contenteditable]');
      if (isElementNode(host) && host.getAttribute('contenteditable') !== 'false') {
        const typedBefore = host.textContent ?? '';
        const onFocusOut = (event: Event) => {
          const next = (event as FocusEvent).relatedTarget;
          if (isNodeLike(next) && host.contains(next)) return;
          if ((host.textContent ?? '') !== typedBefore) this.advanceStep();
        };
        host.addEventListener('focusout', onFocusOut);
        this.cleanupAction = () => host.removeEventListener('focusout', onFocusOut);
        return;
      }

      const initialValue = 'value' in target ? String((target as HTMLInputElement).value ?? '') : '';
      const onChange = () => this.advanceStep();
      const onKeydown = (event: Event) => {
        if ((event as KeyboardEvent).key !== 'Enter') return;
        if (target.tagName?.toUpperCase() === 'TEXTAREA') return;
        const currentValue = 'value' in target ? String((target as HTMLInputElement).value ?? '') : '';
        if (currentValue !== initialValue) this.advanceStep();
      };
      target.addEventListener('change', onChange, { once: true });
      target.addEventListener('keydown', onKeydown, true);
      this.cleanupAction = () => {
        target.removeEventListener('change', onChange);
        target.removeEventListener('keydown', onKeydown, true);
      };
      return;
    }

    const onClick = () => this.advanceStep();
    target.addEventListener('click', onClick, { capture: true, once: true });
    this.cleanupAction = () => target.removeEventListener('click', onClick, true);
  }

  private advanceStep() {
    if (this.completedStepIndex === this.currentStepIndex) return;
    this.completedStepIndex = this.currentStepIndex;
    sendMessage('guideMeStepCompleted', { stepIndex: this.currentStepIndex }).catch((err) =>
      logger.warn('Failed to advance guide me step', err),
    );
  }

  private removeActionDetection() {
    this.cleanupAction?.();
    this.cleanupAction = null;
  }

  private destroyOverlay() {
    this.overlay?.destroy();
    this.overlay = null;
  }
}
