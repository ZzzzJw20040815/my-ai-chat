// Vercel can take a few seconds to charge for a picture, so the balance is read until it moves.
const AFTER_CHARGE_DELAYS_MS = [0, 2000, 5000, 10000];
const AFTER_FAILURE_DELAYS_MS = [3000];
const STALE_AFTER_MS = 60000;

export async function readBalance(fetchImpl = fetch) {
  try {
    const response = await fetchImpl('/api/credits');
    const balance = response.ok ? (await response.json())?.balance : null;
    return typeof balance === 'string' && /^\d+\.\d{2}$/.test(balance) ? balance : null;
  } catch { return null; }
}

/** Keeps the balance on the page current. `show` gets { balance, updating }; a failed read gives a null balance, never an old one. */
export function createCreditMeter({
  show, read = readBalance, now = Date.now, wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  let balance = null, latest = 0, checkedAt = 0, charging = false;
  async function check(delays, changedFrom = undefined) {
    // A newer check replaces this one, so a slow answer cannot overwrite a fresh one.
    const run = ++latest;
    show({ balance, updating: true });
    for (const [index, delay] of delays.entries()) {
      if (delay) await wait(delay);
      if (run !== latest) return;
      const next = await read();
      if (run !== latest) return;
      balance = next; checkedAt = now();
      const settled = index === delays.length - 1
        || (changedFrom != null && balance !== null && balance !== changedFrom);
      show({ balance, updating: !settled });
      if (settled) return;
    }
  }
  return {
    // While a charge is still landing, one early read could bring back the amount from before it.
    refresh: () => charging ? Promise.resolve() : check([0]),
    refreshIfStale() { return now() - checkedAt > STALE_AFTER_MS ? this.refresh() : Promise.resolve(); },
    async afterPicture(charged) {
      charging = charged;
      await check(charged ? AFTER_CHARGE_DELAYS_MS : AFTER_FAILURE_DELAYS_MS, charged ? balance : undefined);
      charging = false;
    },
  };
}
