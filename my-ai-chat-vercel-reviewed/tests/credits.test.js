import test from 'node:test';
import assert from 'node:assert/strict';
import { balanceText, handleCredits } from '../server/credits.js';
import { createCreditMeter, readBalance } from '../ui/credits.js';

const TOKEN = 'oidc-token-sentinel';
const get = (headers = {}, method = 'GET') => new Request('https://site.example/api/credits', { method, headers: { 'x-vercel-oidc-token': TOKEN, ...headers } });

test('only the balance leaves the server, and the project token pays for the lookup', async () => {
  let call;
  const response = await handleCredits(get(), {}, async (url, init) => {
    call = { url, init };
    return Response.json({ balance: '4.987', total_used: '123.45', token_pass: { remaining: '9.00' } });
  });
  assert.equal(call.url, 'https://ai-gateway.vercel.sh/v1/credits');
  assert.equal(call.init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), { balance: '4.98' });
});

test('amounts are rounded down, and anything that is not an amount is refused', () => {
  for (const [value, text] of [['95.5', '95.50'], ['5', '5.00'], ['0.009', '0.00'], ['4.999999', '4.99'], ['-0.02', '0.00'], ['0012.30', '12.30']])
    assert.equal(balanceText(value), text);
  for (const value of [undefined, null, 5, '', 'NaN', '1e3', '$5', '5,00', '<b>5</b>', '1.2.3']) assert.equal(balanceText(value), null);
});

test('failed lookups say nothing about the account', async () => {
  const quiet = console.error; console.error = () => {};
  try {
    const failures = [
      () => Response.json({ error: { message: 'upstream-detail' } }, { status: 401 }), () => Response.json({ total_used: '1.00' }),
      () => new Response('not json'), () => { throw new TypeError('fetch failed upstream-detail'); },
      (_, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))),
    ];
    for (const failure of failures) {
      // AbortSignal.timeout does not keep Node running, so the test does.
      const alive = setTimeout(() => {}, 2000);
      const response = await handleCredits(get(), {}, async (...args) => failure(...args), 20);
      clearTimeout(alive);
      assert.equal(response.status, 502);
      assert.deepEqual(await response.json(), { error: { code: 'CREDITS_UNAVAILABLE' } });
    }
  } finally { console.error = quiet; }
  const never = () => assert.fail('the gateway must not be called');
  assert.equal((await handleCredits(get({ 'x-vercel-oidc-token': '' }), {}, never)).status, 503);
  assert.equal((await handleCredits(get({ 'sec-fetch-site': 'cross-site' }), {}, never)).status, 403);
  assert.equal((await handleCredits(get({ Origin: 'https://other.example' }), {}, never)).status, 403);
  assert.equal((await handleCredits(get({}, 'POST'), {}, never)).status, 405);
});

test('the page accepts only a plain amount', async () => {
  assert.equal(await readBalance(async () => Response.json({ balance: '4.98' })), '4.98');
  for (const body of [{ balance: '4.9' }, { balance: 4.98 }, {}, null]) assert.equal(await readBalance(async () => Response.json(body)), null);
  assert.equal(await readBalance(async () => new Response('<!doctype html>')), null);
  assert.equal(await readBalance(async () => { throw new TypeError('offline'); }), null);
});

function meter(values, clock = { now: 1e6 }) {
  const shown = [], waits = [];
  const instance = createCreditMeter({
    show: state => shown.push(state), read: async () => values.length > 1 ? values.shift() : values[0],
    now: () => clock.now, wait: async ms => { waits.push(ms); },
  });
  return { instance, shown, waits, clock };
}

test('after a picture the balance is read until the charge arrives', async () => {
  const { instance, shown, waits } = meter(['5.00', '5.00', '5.00', '4.99']);
  await instance.refresh();
  await instance.afterPicture(true);
  assert.deepEqual(waits, [2000, 5000]);
  assert.deepEqual(shown.slice(-2), [{ balance: '5.00', updating: true }, { balance: '4.99', updating: false }]);
});

test('a failed read after a picture is not mistaken for the charge, and ends without an amount', async () => {
  const late = meter(['5.00', null, '4.99']);
  await late.instance.refresh(); await late.instance.afterPicture(true);
  assert.deepEqual(late.shown.at(-1), { balance: '4.99', updating: false });
  const down = meter(['5.00', null]);
  await down.instance.refresh(); await down.instance.afterPicture(true);
  assert.deepEqual(down.shown.at(-1), { balance: null, updating: false });
});

test('a slow old answer cannot replace a newer one, and a tap cannot cut a charge check short', async () => {
  const answers = [], shown = [];
  const instance = createCreditMeter({ show: state => shown.push(state), read: () => new Promise(resolve => answers.push(resolve)), wait: async () => {} });
  const first = instance.refresh(), second = instance.refresh();
  answers[1]('4.00'); await second; answers[0]('9.00'); await first;
  assert.deepEqual(shown.at(-1), { balance: '4.00', updating: false });
  const charge = instance.afterPicture(true);
  await instance.refresh();
  assert.equal(answers.length, 3);
  answers[2]('3.99'); await charge;
  assert.deepEqual(shown.at(-1), { balance: '3.99', updating: false });
});

test('coming back to the page reads again only after a minute', async () => {
  const { instance, shown, clock } = meter(['5.00', '15.00']);
  await instance.refresh();
  clock.now += 30000; await instance.refreshIfStale();
  assert.equal(shown.at(-1).balance, '5.00');
  clock.now += 60000; await instance.refreshIfStale();
  assert.equal(shown.at(-1).balance, '15.00');
});
