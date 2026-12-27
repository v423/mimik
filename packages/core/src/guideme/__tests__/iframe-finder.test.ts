// @vitest-environment jsdom

import { strFromU8, unzipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { configureCore } from '@/core/env';
import { findElement } from '@/core/guideme/finder';
import type { ElementMeta, Guide, Screenshot, Step } from '@/core/guides/types';
import { exportGuideAsBundle } from '@/core/transfer/bundle';
import { parseManifest } from '@/core/transfer/schema';

function makeVisible<T extends HTMLElement>(el: T, box = { x: 10, y: 20, width: 120, height: 36 }): T {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      ...box,
      top: box.y,
      left: box.x,
      right: box.x + box.width,
      bottom: box.y + box.height,
    }),
  });
  return el;
}

function makeHidden<T extends HTMLElement>(el: T): T {
  return makeVisible(el, { x: 0, y: 0, width: 0, height: 0 });
}

function mountIframe(
  parentDoc: Document,
  attrs: { id?: string; name?: string; src?: string; title?: string; testId?: string; visible?: boolean },
): { frame: HTMLIFrameElement; doc: Document } {
  const frame = parentDoc.createElement('iframe');
  if (attrs.id) frame.id = attrs.id;
  if (attrs.name) frame.setAttribute('name', attrs.name);
  if (attrs.src) frame.setAttribute('src', attrs.src);
  if (attrs.title) frame.setAttribute('title', attrs.title);
  if (attrs.testId) frame.setAttribute('data-testid', attrs.testId);
  if (attrs.visible === false) makeHidden(frame);
  else makeVisible(frame, { x: 100, y: 80, width: 600, height: 400 });

  const childDoc = parentDoc.implementation.createHTMLDocument(attrs.title ?? 'subframe');
  Object.defineProperty(frame, 'contentDocument', { configurable: true, value: childDoc });
  parentDoc.body.appendChild(frame);
  return { frame, doc: childDoc };
}

function baseMeta(overrides: Partial<ElementMeta> = {}): ElementMeta {
  return {
    tag: 'button',
    cssSelector: '#save-user',
    textContent: '保存',
    ariaLabel: null,
    placeholder: null,
    altText: null,
    name: null,
    role: 'button',
    href: null,
    inputType: null,
    dataTestId: 'save-user-btn',
    rect: { x: 320, y: 260, width: 88, height: 32 },
    devicePixelRatio: 1,
    ...overrides,
  };
}

describe('findElement across nested iframes and dynamic iframe popups', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('locates an element inside a 3-level nested iframe hierarchy using framePath', () => {
    const topDecoy = makeVisible(document.createElement('button'));
    topDecoy.id = 'save-user';
    topDecoy.textContent = '保存';
    topDecoy.setAttribute('data-testid', 'save-user-btn');
    document.body.appendChild(topDecoy);

    const level1 = mountIframe(document, { id: 'workspace-frame', src: 'https://admin.example.com/workspace' });
    const level2 = mountIframe(level1.doc, {
      name: 'orderDetail',
      src: 'https://admin.example.com/orders/detail?id=10',
    });
    const siblingModal = mountIframe(level2.doc, {
      id: 'remark-modal',
      src: 'https://admin.example.com/modals/remark',
    });
    const siblingDecoy = makeVisible(siblingModal.doc.createElement('button'));
    siblingDecoy.id = 'save-user';
    siblingDecoy.textContent = '保存';
    siblingDecoy.setAttribute('data-testid', 'save-user-btn');
    siblingModal.doc.body.appendChild(siblingDecoy);

    const editModal = mountIframe(level2.doc, {
      id: 'edit-user-modal',
      src: 'https://admin.example.com/modals/edit-user?userId=999',
    });
    const targetBtn = makeVisible(editModal.doc.createElement('button'));
    targetBtn.id = 'save-user';
    targetBtn.textContent = '保存';
    targetBtn.setAttribute('data-testid', 'save-user-btn');
    editModal.doc.body.appendChild(targetBtn);

    const meta = baseMeta({
      framePath: [
        { id: 'workspace-frame', src: 'https://admin.example.com/workspace' },
        { name: 'orderDetail', src: 'https://admin.example.com/orders/detail?id=1' },
        { id: 'edit-user-modal', src: 'https://admin.example.com/modals/edit-user?userId=42' },
      ],
    });

    const result = findElement(meta, document);
    expect(result.element).toBe(targetBtn);
    expect(result.matchDetails.cssSelector).toBe(1);
  });

  it('does not falsely match a parent-page decoy while waiting for a dynamic iframe popup to open', () => {
    const parentInput = makeVisible(document.createElement('input'));
    parentInput.setAttribute('placeholder', '请输入手机号');
    parentInput.setAttribute('name', 'phone');
    document.body.appendChild(parentInput);

    const meta = baseMeta({
      tag: 'input',
      cssSelector: 'input[name="phone"]',
      textContent: null,
      dataTestId: null,
      placeholder: '请输入手机号',
      name: 'phone',
      role: 'input',
      framePath: [{ id: 'user-edit-popup', src: 'https://admin.example.com/modals/edit-user' }],
    });

    expect(findElement(meta, document).element).toBeNull();

    const hiddenPopup = mountIframe(document, {
      id: 'user-edit-popup',
      src: 'https://admin.example.com/modals/edit-user',
      visible: false,
    });
    const popupInput = makeVisible(hiddenPopup.doc.createElement('input'));
    popupInput.setAttribute('placeholder', '请输入手机号');
    popupInput.setAttribute('name', 'phone');
    hiddenPopup.doc.body.appendChild(popupInput);

    expect(findElement(meta, document).element).toBeNull();

    makeVisible(hiddenPopup.frame, { x: 240, y: 160, width: 480, height: 320 });
    expect(findElement(meta, document).element).toBe(popupInput);
  });

  it('maintains backward compatibility for legacy steps without framePath by falling back to subframes', () => {
    const modal = mountIframe(document, { id: 'legacy-modal', src: 'https://admin.example.com/modals/edit' });
    const modalBtn = makeVisible(modal.doc.createElement('button'));
    modalBtn.id = 'confirm-edit';
    modalBtn.textContent = '确认修改';
    modal.doc.body.appendChild(modalBtn);

    const legacyMeta = baseMeta({
      cssSelector: '#confirm-edit',
      textContent: '确认修改',
      dataTestId: null,
      framePath: undefined,
    });

    expect(findElement(legacyMeta, document).element).toBe(modalBtn);
  });
});

describe('framePath persistence in .mimik bundles', () => {
  it('preserves and scrubs framePath src URLs across bundle export and manifest parsing', async () => {
    configureCore({
      client: 'extension',
      t: (key: string) => key,
      assetUrl: (path: string) => path,
      storage: {
        get: async () => ({}),
        set: async () => {},
      },
    });

    const guide: Guide = {
      id: 'g-1',
      title: 'Edit order user',
      createdAt: 1000,
      updatedAt: 1000,
      stepIds: ['s-1'],
      starred: false,
      deletedAt: null,
    };
    const steps: Step[] = [
      {
        id: 's-1',
        guideId: 'g-1',
        index: 0,
        description: 'Click Save',
        action: 'click',
        url: 'https://admin.example.com/orders/123?token=secret',
        timestamp: 1000,
        elementMeta: baseMeta({
          cssSelector: '#save-user',
          framePath: [
            {
              cssSelector: '#order-frame',
              id: 'order-frame',
              name: 'orderFrame',
              title: 'Order',
              dataTestId: null,
              src: 'https://admin.example.com/frames/order?token=secret',
              index: 0,
            },
            {
              cssSelector: '#edit-modal',
              id: 'edit-modal',
              name: null,
              title: 'Edit User',
              dataTestId: 'edit-user-iframe',
              src: 'https://admin.example.com/modals/edit-user?userId=456',
              index: 1,
            },
          ],
        }),
      },
    ];

    const blob = await exportGuideAsBundle(guide, steps, new Map<string, Screenshot>(), {
      stripInputValues: true,
      urls: 'path',
    });
    const entries = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    const rawManifest = JSON.parse(strFromU8(entries['manifest.json']!)) as unknown;
    const parsed = parseManifest(rawManifest);

    expect(parsed.steps[0]?.url).toBe('https://admin.example.com/orders/123');
    expect(parsed.steps[0]?.elementMeta?.framePath).toEqual([
      {
        cssSelector: '#order-frame',
        id: 'order-frame',
        name: 'orderFrame',
        title: 'Order',
        dataTestId: null,
        src: 'https://admin.example.com/frames/order',
        index: 0,
      },
      {
        cssSelector: '#edit-modal',
        id: 'edit-modal',
        name: null,
        title: 'Edit User',
        dataTestId: 'edit-user-iframe',
        src: 'https://admin.example.com/modals/edit-user',
        index: 1,
      },
    ]);
  });
});
