import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { chatMatches, groupedHistory, historyGroup, titleFromMessage } from '../ui/history.js';
import { createStreamRenderer, patchHtml } from '../ui/stream-render.js';

test('history groups follow the last activity date instead of a stored label', () => {
  const now = new Date(2026, 11, 27, 9, 0), ago = days => new Date(2026, 11, 27 - days, 23, 30).toISOString();
  assert.deepEqual([0, 1, 2, 7, 8, 30, 31].map(days => historyGroup(ago(days), now)),
    ['Today', 'Yesterday', 'Previous 7 days', 'Previous 7 days', 'Previous 30 days', 'Previous 30 days', 'Older']);
  assert.equal(historyGroup('not-a-date', now), 'Older');
  const groups = groupedHistory([{ id: 'old', updatedAt: ago(40) }, { id: 'a', updatedAt: ago(1) }, { id: 'b', updatedAt: ago(0) }], now);
  assert.deepEqual(groups.map(([label, chats]) => [label, chats[0].id]), [['Today', 'b'], ['Yesterday', 'a'], ['Older', 'old']]);
});

test('titles come from the first message, and search covers message text', () => {
  assert.equal(titleFromMessage('\n## **Plan** my   trip\nDetails'), 'Plan my trip');
  assert.equal(titleFromMessage('call snake_case_name()'), 'call snake_case_name()');
  assert.equal(titleFromMessage('```'), '');
  assert.equal([...titleFromMessage('故'.repeat(80))].length, 48);
  const chat = { title: 'Trip', messages: [{ content: 'Lisbon' }, { content: '', variants: [{ content: 'Take tram 28' }] }] };
  assert.equal(chatMatches(chat, 'tram'), true);
  assert.equal(chatMatches(chat, 'paris'), false);
});

test('stream updates coalesce per frame, back off after slow paints and can be cancelled', () => {
  const frames = [], paints = []; let clock = 0;
  const renderer = createStreamRenderer(text => { paints.push(text); clock += 10; }, { requestFrame: f => frames.push(f), now: () => clock });
  for (const text of ['a', 'ab', 'abc']) renderer.schedule(text);
  assert.equal(frames.length, 1);
  frames.shift()(); assert.deepEqual(paints, ['abc']);
  renderer.schedule('abcd'); frames.shift()(); assert.equal(paints.length, 1);
  clock += 20; frames.shift()(); assert.deepEqual(paints, ['abc', 'abcd']);
  renderer.schedule('late'); renderer.cancel(); clock += 100; frames.shift()();
  assert.equal(paints.length, 2);
});

test('patching keeps finished blocks in place', () => {
  const { document } = new JSDOM('<div id="x"><p>one</p><p>tw</p></div>').window;
  const element = document.querySelector('#x'), first = element.firstChild;
  patchHtml(element, '<p>one</p><p>two</p><p>three</p>');
  assert.equal(element.firstChild, first);
  assert.equal(element.innerHTML, '<p>one</p><p>two</p><p>three</p>');
});

test('the chat pane has no smooth scrolling, which would break auto-follow while streaming', async () => {
  const css = await readFile(new URL('../ui/styles.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css.match(/\n\.conversation\s*\{([^}]*)\}/)[1], /(?<!over)scroll-behavior/);
});

test('phone layout has one-tap new chat, home-screen metadata and an installable manifest', async () => {
  const html = await readFile(new URL('../ui/index.html', import.meta.url), 'utf8');
  assert.match(html, /viewport-fit=cover/);
  assert.match(html, /id="mobileNewChat"[^>]*aria-label="New chat"/);
  const manifest = JSON.parse(await readFile(new URL('../ui/public/manifest.webmanifest', import.meta.url), 'utf8'));
  assert.equal(manifest.display, 'standalone');
  for (const icon of manifest.icons) assert.ok((await readFile(new URL('../ui/public' + icon.src, import.meta.url))).length > 0);
});
