import Keychain, { type SetOptions } from 'react-native-keychain';

import type { SilentPaymentUTXOSerializable, StagedScanData } from './types';

/**
 * Background scan results are staged here until the main app merges them
 * (see HDSilentPaymentsWallet.mergeStagedScanResults). Stored in the keychain
 * (device-bound, OS-encrypted, AFTER_FIRST_UNLOCK) rather than a plain file so
 * UTXO/balance metadata never sits unprotected on disk, and so background runs
 * on a locked device can write it. The payload is small: a cursor plus the few
 * UTXOs found since the app was last opened.
 */
const SERVICE = 'com.shroudwallet.app.background.staging';

const KEYCHAIN_OPTIONS: SetOptions = {
  service: SERVICE,
  accessible: Keychain.ACCESSIBLE.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

// One staging operation at a time. A scan and a merge can run in the same JS runtime (iOS mounts
// the whole app on a background launch), and each is a read followed by a write: interleaved, a
// merge's reset wipes a find the scan appended in between, and the scan's next append then moves
// the cursor past it.
let queue: Promise<unknown> = Promise.resolve();

function exclusive<T>(operation: () => Promise<T>): Promise<T> {
  const run = queue.then(operation, operation);
  queue = run.catch(() => undefined);
  return run;
}

/** Throws when the keychain cannot be read: only a missing entry means "nothing staged". */
async function readStagingStrict(): Promise<StagedScanData | null> {
  const result = await Keychain.getGenericPassword({ service: SERVICE });
  if (!result) return null;

  const staged = JSON.parse(result.password) as StagedScanData;
  if (staged.schema !== 1 || typeof staged.cursor !== 'number') return null;

  return staged;
}

async function readStagingOrNull(): Promise<StagedScanData | null> {
  try {
    return await readStagingStrict();
  } catch (error) {
    console.warn('[BackgroundScan] Failed to read staging:', error);
    return null;
  }
}

async function resetStaging(): Promise<void> {
  try {
    await Keychain.resetGenericPassword({ service: SERVICE });
  } catch (error) {
    console.warn('[BackgroundScan] Failed to clear staging:', error);
  }
}

export function readStaging(): Promise<StagedScanData | null> {
  return exclusive(readStagingOrNull);
}

/**
 * Hand over everything staged and leave staging empty, as one step. Whatever a scan appends
 * afterwards starts a new record, so nothing is ever removed without having been handed over.
 */
export function takeStaging(): Promise<StagedScanData | null> {
  return exclusive(async () => {
    const staged = await readStagingOrNull();
    if (staged) await resetStaging();
    return staged;
  });
}

async function writeStaging(staged: StagedScanData): Promise<void> {
  await Keychain.setGenericPassword(SERVICE, JSON.stringify(staged), KEYCHAIN_OPTIONS);
}

/**
 * Read-modify-write append. UTXOs are deduped on txid:vout, and the cursor only
 * ever advances — the write happens atomically at the keychain-value level, so a
 * task killed mid-run leaves either the old or the new state, never a cursor
 * pointing past unsaved UTXOs.
 *
 * A failed read rejects instead of counting as "nothing staged": writing over it
 * would drop the earlier finds while the cursor moves past their blocks.
 *
 * @returns how many of `utxos` were not staged already
 */
export function appendStagedUtxos(walletID: string, utxos: SilentPaymentUTXOSerializable[], newCursor: number): Promise<number> {
  return exclusive(async () => {
    const existing = await readStagingStrict();
    const base: StagedScanData =
      existing && existing.walletID === walletID ? existing : { walletID, cursor: 0, utxos: [], updatedAt: 0, schema: 1 };

    const seen = new Set(base.utxos.map(u => `${u.txid}:${u.vout}`));
    const fresh = utxos.filter(u => !seen.has(`${u.txid}:${u.vout}`));

    await writeStaging({
      ...base,
      cursor: Math.max(base.cursor, newCursor),
      utxos: [...base.utxos, ...fresh],
      updatedAt: Date.now(),
    });
    return fresh.length;
  });
}

export function clearStaging(): Promise<void> {
  return exclusive(resetStaging);
}
