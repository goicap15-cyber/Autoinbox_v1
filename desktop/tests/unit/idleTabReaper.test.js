const test = require('node:test');
const assert = require('node:assert/strict');
const { selectTabsToReap } = require('../../extension/idleTabReaper');

test('selectTabsToReap protects primary chat tab and reaps idle auxiliary tabs >= 90s', () => {
  const now = 10_000_000;
  const tabs = [
    { id: 1, windowId: 100, url: 'https://www.facebook.com/messages/t/111', active: true, pinned: false },
    { id: 2, windowId: 100, url: 'https://www.facebook.com/messages/t/222', active: false, pinned: false }, // history idle 120s
    { id: 3, windowId: 100, url: 'https://www.facebook.com/messages/requests', active: false, pinned: false }, // requests idle 30s (keep)
    { id: 4, windowId: 100, url: 'https://business.facebook.com/latest/inbox/all', active: false, pinned: false }, // biz idle 120s
    { id: 5, windowId: 100, url: 'https://www.facebook.com/profile.php?id=999', active: false, pinned: true }, // orphan pinned profile 60s
  ];
  const registryEntries = [
    ['personal:acc1:chat', 1],
    ['personal:acc1:history', 2],
    ['personal:acc1:requests', 3],
  ];
  const tabLastUsedAt = new Map([
    [1, now - 300_000],
    [2, now - 120_000],
    [3, now - 30_000],
    [4, now - 120_000],
    [5, now - 60_000],
  ]);

  const result = selectTabsToReap({ tabs, registryEntries, tabLastUsedAt, focusedWindowId: null, now });
  assert.deepEqual(result.tabIdsToClose.sort((a, b) => a - b), [2, 4, 5]);
  assert.deepEqual(result.rolesToUnregister, ['personal:acc1:history']);
});

test('selectTabsToReap never closes the last tab in a window or a focused active tab', () => {
  const now = 10_000_000;
  const singleTabResult = selectTabsToReap({
    tabs: [{ id: 10, windowId: 1, url: 'https://business.facebook.com/latest/inbox/all', active: false }],
    registryEntries: [],
    tabLastUsedAt: new Map([[10, now - 500_000]]),
    now,
  });
  assert.deepEqual(singleTabResult.tabIdsToClose, []);

  const focusedActiveResult = selectTabsToReap({
    tabs: [
      { id: 1, windowId: 200, url: 'https://www.facebook.com/messages/t/111', active: false },
      { id: 2, windowId: 200, url: 'https://www.facebook.com/messages/requests', active: true },
    ],
    registryEntries: [
      ['personal:acc1:chat', 1],
      ['personal:acc1:requests', 2],
    ],
    tabLastUsedAt: new Map([
      [1, now - 300_000],
      [2, now - 300_000],
    ]),
    focusedWindowId: 200,
    now,
  });
  assert.deepEqual(focusedActiveResult.tabIdsToClose, []);
});

test('selectTabsToReap protects busy roles in protectedRoleSuffixes while still reaping unrelated junk tabs', () => {
  const now = 10_000_000;
  const tabs = [
    { id: 1, windowId: 100, url: 'https://www.facebook.com/messages/t/1', active: true, pinned: false },
    { id: 2, windowId: 100, url: 'https://www.facebook.com/messages/t/2', active: false, pinned: false }, // history
    { id: 3, windowId: 100, url: 'https://www.facebook.com/messages/requests', active: false, pinned: false }, // discovery
    { id: 4, windowId: 100, url: 'https://business.facebook.com/latest/inbox/all', active: false, pinned: false }, // biz junk
    { id: 5, windowId: 100, url: 'https://www.facebook.com/profile.php?id=888', active: false, pinned: true }, // orphan pinned
  ];
  const registryEntries = [
    ['personal:acc1:chat', 1],
    ['personal:acc1:history', 2],
    ['personal:acc1:discovery', 3],
  ];
  const tabLastUsedAt = new Map([
    [1, now - 500_000],
    [2, now - 200_000],
    [3, now - 200_000],
    [4, now - 200_000],
    [5, now - 200_000],
  ]);

  const result = selectTabsToReap({
    tabs,
    registryEntries,
    tabLastUsedAt,
    protectedRoleSuffixes: [':discovery', ':requests', ':history'],
    now,
  });

  assert.deepEqual(result.tabIdsToClose.sort((a, b) => a - b), [4, 5]);
  assert.deepEqual(result.rolesToUnregister, []);
});
