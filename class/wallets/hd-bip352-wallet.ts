import BigNumber from 'bignumber.js';
import * as bip39 from 'bip39';
import { Buffer } from 'buffer';
import { ECPairFactory, ECPairInterface } from 'ecpair';
import { AbstractHDElectrumWallet, isChangeOutput } from './abstract-hd-electrum-wallet.ts';
import * as Electrum from '../../modules/Electrum';
import { getDefaultIndexer, SilentPaymentIndexer } from '../../modules/SilentPaymentIndexer';
import ecc from '../../modules/noble_ecc';
import {
  calculateSumOfPrivateKeys,
  createInputHash,
  createTaggedHash,
  scanOutputs,
  serialiseUint32,
  type PrivateKey,
} from '@silent-pay/core';
import {
  getSilentPaymentAddress,
  getSilentPaymentChangeAddress,
  getScanPrivateKey,
  getSpendPrivateKey,
  getSpendPublicKey,
  getSilentPaymentChangeSpendPrivateKey,
  getSilentPaymentChangeSpendPublicKey,
  getSilentPaymentChangeLabelMap,
  SP_CHANGE_LABEL,
  RustTransactionProcessor,
  createTransactionProcessor,
  type IndexerTransaction,
  type SilentPaymentUTXO,
  type SilentPaymentUTXOSerializable,
  type ScanProgressCallback,
  type ScanStateInfo,
  type ScanStatus,
  IDLE_SCAN_STATE,
  type IScannableWallet,
  isSilentPaymentAddress,
  findSmallestOutpoint,
  resolveSilentPaymentTargets,
} from '../../helpers/silent-payments';
import { clampBirthHeight } from '../../modules/constants';
import { normaliseStoredNetworkId } from './abstract-wallet';
import { CreateTransactionResult, CreateTransactionTarget, CreateTransactionUtxo, Transaction, Utxo } from './types.ts';
import * as bitcoin from 'bitcoinjs-lib';
import { HDTaprootWallet } from './hd-taproot-wallet.ts';

const ECPair = ECPairFactory(ecc);

// Psbt validators receive (pubkey, msghash, signature); ecc.verifySchnorr expects (msghash, pubkey, signature)
const verifySchnorrSig = (pubkey: Uint8Array, msghash: Uint8Array, signature: Uint8Array): boolean =>
  ecc.verifySchnorr!(msghash, pubkey, signature);

/** SP UTXOs are the ones carrying their BIP-352 tweak; anything else is a regular BIP-86 UTXO. */
const isSilentPaymentUtxo = (utxo: object): utxo is SilentPaymentUTXO => 'tweak' in utxo && utxo.tweak instanceof Uint8Array;

/** A spend keypair a silent payment output can belong to (main, or label-0 change). */
interface SpendKeyPair {
  spendPriv: Uint8Array;
  spendPub: Uint8Array;
}

/** What spending one of our UTXOs takes; see `resolveInputKeys`. */
interface InputKeys {
  keyPair: ECPairInterface;
  tapInternalKey: Buffer;
}

// Minimum gap between scan-progress state emissions, to avoid flooding React with re-renders.
const SCAN_PROGRESS_THROTTLE_MS = 500;
// Number of recent progress samples kept for the windowed ETA throughput estimate.
const SCAN_ETA_ROLLING_WINDOW = 10;
// Consecutive failed birth-height lookups before we stop deferring and scan from the fallback height.
const BIRTH_RESOLUTION_MAX_ATTEMPTS = 3;
const POLLING_INTERVAL_MS = 30000;
// After repeated failed checks, polls back off to 30s, 1m, 2m, 4m, then every 5m apart: the error clears
// itself once the indexer is back, without asking it every 30s while it's down.
const POLLING_MAX_BACKOFF_MS = 5 * 60 * 1000;
// Electrum requests have no timeout of their own, and one sent on a connection that died without an error is
// never answered: no scan or payment check waits longer than this on one.
const ELECTRUM_WAIT_MS = 20000;
// The scan couldn't start: the wallet's birth height is still being looked up (see _resolvePendingBirthHeight).
const BIRTH_HEIGHT_PENDING = 'BIRTH_HEIGHT_PENDING';
// How often a scan saves its progress alone. Each save writes every wallet on the JS thread, and an
// app killed mid-scan only rescans what it hadn't saved: coins found are saved at once regardless.
const PROGRESS_PERSIST_INTERVAL_MS = 15000;

/** Waits for `promise` to settle, but no longer than `ms`. Never rejects. */
const settleWithin = async (promise: Promise<unknown>, ms: number): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>(resolve => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([promise.catch(() => {}), timeout]);
  clearTimeout(timer);
};

type UpdateBirthHeightOptions = { resetScan?: boolean; pendingTimestamp?: number | null };

/** Asks for the wallet to be saved: after a short wait for more to save, unless `immediately`. */
type PersistCallback = (options?: { immediately?: boolean }) => void;

export type OwnedOutput = {
  vout: number;
  value: number; // sats
  kind: 'silent-payment' | 'regular';
  address?: string; // regular only
  // regular: an internal (change) chain address. silent-payment: a label-0 change match.
  // Either way, it's our own change, not a payment from someone else.
  isChange?: boolean;
};

export type ScanByTxidResult = {
  found: boolean;
  outputs: OwnedOutput[];
  totalValue: number;
  confirmations: number;
  // True when both the SP and regular branches threw, as opposed to running cleanly and finding
  // nothing — lets the caller tell "couldn't check" apart from "checked, no payment there".
  bothBranchesFailed: boolean;
};

export type DetectedPayment = {
  found: boolean;
  outputs: OwnedOutput[];
  totalValue: number;
  /** Electrum's confirmation count for the transaction: 0 while it is in the mempool. */
  confirmations: number;
};

// What getTransactions knows about our coins and addresses, worked out once per call.
type Ownership = {
  spUtxosByOutpoint: Map<string, SilentPaymentUTXO>;
  regularAddressChains: Map<string, 'receive' | 'change'>;
  // the spends broadcast from this device, the only ones whose SP outputs the post-broadcast scan stored
  broadcastHere: Set<string>;
};

// A regular output matched against this wallet's addresses, plus the derivation index needed to
// advance the discovery frontier. Internal handoff between detectRegularOutputs and
// ingestRegularOutputs only — never returned from scanByTxid, so OwnedOutput itself stays free of
// wallet-internal detail.
type RegularOutputMatch = OwnedOutput & { index: number };

export class HDSilentPaymentsWallet extends HDTaprootWallet implements IScannableWallet {
  static readonly type = 'HDSilentPaymentsWallet';
  static readonly typeReadable = 'HD Silent Payments';
  static readonly derivationPath = "m/86'/0'/0'";
  // @ts-ignore: override
  public readonly type = HDSilentPaymentsWallet.type;
  // @ts-ignore: override
  public readonly typeReadable = HDSilentPaymentsWallet.typeReadable;

  private cachedSeed: Buffer | null = null;
  private spendKeyCandidates: SpendKeyPair[] | null = null;
  private transactionProcessor: RustTransactionProcessor | null = null;
  private lastScannedBlock: number = 0;
  // 0 means "not set yet"; the per-network activation height is applied by
  // `getEffectiveBirthHeight`. Deliberately *not* initialised from the network here: on
  // deserialization this field initialiser runs before `fromJson` has restored `networkId`, so
  // reading the network at this point would use whichever chain happens to be selected.
  private _birthHeight: number = 0;
  private _birthTimestamp: number | null = null; // set when indexer is unreachable, resolved to height on next scan
  private _birthResolutionFailures: number = 0; // consecutive failed attempts to resolve _birthTimestamp
  private spUTXOsCache: SilentPaymentUTXO[] | null = null;
  // Whether each SP output of ours is label-0 change, by outpoint (see isSpChange): it takes EC
  // math, and the answer never changes, while getTransactions asks on every render of the list.
  private spChangeByOutpoint: Map<string, boolean> = new Map();
  private activeScanPromise: Promise<number> | null = null;
  private cancelScanCallbackScan: boolean = false;
  private _pollTimer: ReturnType<typeof setTimeout> | null = null;
  // failed checks in a row, for the polls' backoff (see POLLING_MAX_BACKOFF_MS)
  private _consecutiveScanFailures: number = 0;
  // shared while they run, so checks and scans started meanwhile join them rather than send their requests again
  private _activeCheck: Promise<number> | null = null;
  private _activeRegularSync: Promise<void> | null = null;
  private _activeSpentCheck: Promise<void> | null = null;
  private _lastProgressPersistAt: number = 0;
  private onBalanceChangeCallback: (() => void) | null = null;
  private onPersistCallback: PersistCallback | null = null;
  private _sp_spending_txs: Transaction[] = [];
  private _sp_pending_inputs: Set<string> = new Set(); // "txid:vout"

  private _scanState: ScanStateInfo = IDLE_SCAN_STATE;
  private _scanPaused: boolean = false;
  private _scanResumeResolver: (() => void) | null = null;
  private _scanResumePromise: Promise<void> | null = null;
  private _lastProgressEmitTime: number = 0;
  // rolling window of {wall-clock time, cumulative percentComplete} samples, used for ETA
  private _scanSamples: { t: number; percent: number }[] = [];
  private _scanStartTime: number = 0;
  private _onScanStateChangeCallback: ((state: ScanStateInfo) => void) | null = null;

  // never written to disk and ignored by fromJson. _utxo is rebuilt from _utxos_serializable,
  // everything else is in-memory only
  private static readonly NON_PERSISTED_KEYS: ReadonlySet<string> = new Set([
    'cachedSeed',
    'spendKeyCandidates',
    'transactionProcessor',
    'spUTXOsCache',
    'spChangeByOutpoint',
    'activeScanPromise',
    'cancelScanCallbackScan',
    '_pollTimer',
    '_consecutiveScanFailures',
    '_activeCheck',
    '_activeRegularSync',
    '_activeSpentCheck',
    '_lastProgressPersistAt',
    'onBalanceChangeCallback',
    'onPersistCallback',
    '_scanState',
    '_scanPaused',
    '_scanResumeResolver',
    '_scanResumePromise',
    '_lastProgressEmitTime',
    '_scanSamples',
    '_scanStartTime',
    '_onScanStateChangeCallback',
    '_utxo',
  ]);

  // Runtime fields this class no longer has. Wallets saved before runtime fields were kept out of storage can still
  // carry them, so fromJson skips them rather than restore them as stray properties.
  private static readonly RETIRED_RUNTIME_KEYS: ReadonlySet<string> = new Set(['pollingIntervalId', 'isPollingActive']);

  setOnBalanceChangeCallback(callback: (() => void) | null): void {
    this.onBalanceChangeCallback = callback;
  }

  setOnPersistCallback(callback: PersistCallback | null): void {
    this.onPersistCallback = callback;
  }

  setOnScanStateChangeCallback(callback: ((state: ScanStateInfo) => void) | null): void {
    this._onScanStateChangeCallback = callback;
  }

  getScanState(): ScanStateInfo {
    return { ...this._scanState, lastScannedBlock: this.lastScannedBlock };
  }

  pauseScan(): void {
    if (!this._scanPaused && this.activeScanPromise !== null) {
      this._scanPaused = true;
      this._scanResumePromise = new Promise<void>(resolve => {
        this._scanResumeResolver = resolve;
      });
      this._emitScanState('paused');
      // Progress is saved only now and then while a scan runs (see commitUTXOs), and a paused scan may never
      // resume: a scan is paused on the app's way into the background, where the system can end it. So now,
      // rather than after the usual wait for more to save.
      this.onPersistCallback?.({ immediately: true });
    }
  }

  resumeScan(): void {
    if (this._clearPause()) {
      this._scanSamples = [];
      if (this.activeScanPromise !== null) {
        this._emitScanState('scanning');
      }
    }
  }

  /** Lets a paused scan carry on, or drops a pause its scan no longer needs. False when nothing was paused. */
  private _clearPause(): boolean {
    if (!this._scanPaused) return false;
    this._scanPaused = false;
    this._scanResumeResolver?.();
    this._scanResumeResolver = null;
    this._scanResumePromise = null;
    return true;
  }

  private _emitScanState(status: ScanStatus, overrides?: Partial<ScanStateInfo>): void {
    this._scanState = { ...this._scanState, status, ...overrides, lastScannedBlock: this.lastScannedBlock };
    this._onScanStateChangeCallback?.(this._scanState);
  }

  /**
   * Emits idle or error only when that isn't the state already: polls end here every 30s, and every
   * emission re-renders whatever reads the scan state, changed or not.
   */
  private _settle(status: 'idle' | 'error', error: string | null = null): void {
    const state = this._scanState;
    if (state.status === status && state.error === error && state.lastScannedBlock === this.lastScannedBlock) return;
    this._emitScanState(status, status === 'idle' ? IDLE_SCAN_STATE : { error });
  }

  /** A check reached the indexer: drop any backoff, and keep watching for blocks once at the tip. */
  private _onCheckSucceeded(atTip: boolean): void {
    this._consecutiveScanFailures = 0;
    if (atTip) this._schedulePoll(POLLING_INTERVAL_MS);
  }

  /** Keeps polling after a failed check, so its error clears itself once the indexer is back, backing off. */
  private _onCheckFailed(): void {
    this._consecutiveScanFailures++;
    this._schedulePoll(Math.min(POLLING_INTERVAL_MS * 2 ** (this._consecutiveScanFailures - 1), POLLING_MAX_BACKOFF_MS));
  }

  private async _waitIfPaused(): Promise<void> {
    if (this._scanPaused && this._scanResumePromise) {
      await this._scanResumePromise;
    }
  }

  static fromMnemonic(mnemonic: string, passphrase?: string): HDSilentPaymentsWallet {
    const wallet = new HDSilentPaymentsWallet();
    wallet.setSecret(mnemonic);
    if (passphrase) wallet.setPassphrase(passphrase);
    return wallet;
  }

  // SP wallets always derive at the BIP-86 default; moving off it silently changes every
  // address the wallet has ever shown, so this is a hard error rather than a no-op override.
  setDerivationPath(path: string): never {
    throw new Error(`HDSilentPaymentsWallet is locked to ${HDSilentPaymentsWallet.derivationPath}; refusing to set it to ${path}`);
  }

  static fromJson(obj: string): HDSilentPaymentsWallet {
    const data = JSON.parse(obj);
    const wallet = new HDSilentPaymentsWallet();

    // `new` stamped the wallet with whichever chain is selected right now. Pin it to the stored
    // one before the copy loop, so nothing computed from `networkId` can inherit the ambient
    // chain. Wallets stored before multi-network support carry no `networkId` and are all
    // mainnet — see `normaliseStoredNetworkId`.
    wallet.networkId = normaliseStoredNetworkId(data.networkId);

    for (const key of Object.keys(data)) {
      if (key === '_utxos_serializable') {
        const serializable = data[key] || [];
        wallet._utxo = serializable.map((utxo: SilentPaymentUTXOSerializable) => ({
          ...utxo,
          tweak: new Uint8Array(Buffer.from(utxo.tweakHex, 'hex')),
        }));
      } else if (key === 'lastScannedBlock') {
        wallet.lastScannedBlock = data[key] || 0;
      } else if (key === '_birthHeight') {
        wallet._birthHeight = data[key] || 0;
      } else if (key === '_birthTimestamp') {
        wallet._birthTimestamp = data[key] ?? null;
      } else if (key === '_sp_spending_txs') {
        wallet._sp_spending_txs = data[key] || [];
      } else if (key === '_sp_pending_inputs') {
        wallet._sp_pending_inputs = new Set(data[key] || []);
      } else if (
        key !== 'networkId' && // resolved above; the raw value may be unrecognised
        !HDSilentPaymentsWallet.NON_PERSISTED_KEYS.has(key) &&
        !HDSilentPaymentsWallet.RETIRED_RUNTIME_KEYS.has(key)
      ) {
        (wallet as any)[key] = data[key];
      }
    }

    if (!(wallet._sp_pending_inputs instanceof Set)) {
      wallet._sp_pending_inputs = new Set();
    }

    // Anything the constructor defaulted from the ambient chain and the blob did not override has
    // to be recomputed for the stored one — here, the derivation path.
    if (data._derivationPath === undefined) wallet.applyNetworkDefaults();

    return wallet;
  }

  /** Plain-object form written to storage: serializable fields only, no runtime state. */
  toPersistable(): Record<string, unknown> {
    const obj: Record<string, unknown> = { ...(this as any) };
    for (const k of HDSilentPaymentsWallet.NON_PERSISTED_KEYS) delete obj[k];
    return obj;
  }

  prepareForSerialization(): void {
    super.prepareForSerialization();

    // IMPORTANT: serialize ALL SP UTXOs (both spent and unspent)
    // we need spent UTXOs for transaction history and value calculations
    const allSpUtxos = this._utxo.filter(isSilentPaymentUtxo);

    (this as any)._utxos_serializable = allSpUtxos.map((utxo): SilentPaymentUTXOSerializable => {
      const { tweak, ...rest } = utxo;
      return {
        ...rest,
        tweakHex: Buffer.from(tweak).toString('hex'),
      };
    });

    (this as any).lastScannedBlock = this.lastScannedBlock;
    (this as any)._birthHeight = this._birthHeight;
    (this as any)._birthTimestamp = this._birthTimestamp;
    (this as any)._sp_spending_txs = this._sp_spending_txs;
    (this as any)._sp_pending_inputs = Array.from(this._sp_pending_inputs);
  }

  private getSilentPaymentUTXOs(): SilentPaymentUTXO[] {
    if (this.spUTXOsCache !== null) {
      return this.spUTXOsCache;
    }

    this.spUTXOsCache = this._utxo.filter(isSilentPaymentUtxo);

    return this.spUTXOsCache;
  }

  private invalidateUTXOCache(): void {
    this.spUTXOsCache = null;
  }

  /**
   * 'added' for a coin new to the wallet, 'confirmed' when it fills in the block details of a coin held
   * unconfirmed, or null when the wallet already knew all of it.
   */
  private addUTXO(utxo: SilentPaymentUTXO): 'added' | 'confirmed' | null {
    const key = `${utxo.txid}:${utxo.vout}`;
    const existing = this._utxo.find(u => `${u.txid}:${u.vout}` === key) as SilentPaymentUTXO | undefined;

    if (existing) {
      // The post-broadcast scan stores a placeholder with height 0 and no block hash.
      // Reconcile it when the indexer later returns the confirmed record, otherwise the
      // placeholder metadata sticks forever.
      if (existing.height === 0 && utxo.height > 0) {
        existing.height = utxo.height;
        existing.blockHash = utxo.blockHash;
        existing.blockTime = utxo.blockTime;
        this.invalidateUTXOCache();
        return 'confirmed';
      }
      return null;
    }

    this._utxo.push(utxo);
    this.invalidateUTXOCache();
    return 'added';
  }

  private markUTXOAsSpent(txid: string, vout: number): boolean {
    const utxo = this._utxo.find(u => u.txid === txid && u.vout === vout) as SilentPaymentUTXO | undefined;

    if (!utxo) {
      console.warn(`[SP] markUTXOAsSpent: UTXO not found ${txid}:${vout}`);
      return false;
    }

    if (!('tweak' in utxo)) {
      console.warn(`[SP] markUTXOAsSpent: Not an SP UTXO ${txid}:${vout}`);
      return false;
    }

    if (utxo.isSpent) {
      return false;
    }

    utxo.isSpent = true;
    this.invalidateUTXOCache();

    this.onBalanceChangeCallback?.();
    this.onPersistCallback?.();

    return true;
  }

  /**
   * The indexer doesn't report spends, and markUTXOAsSpent only sees this device's own broadcasts,
   * so a restored wallet would count SP coins spent long ago. Every SP output has its own taproot
   * address, so ask Electrum: a coin it knows (funding tx in the address history) but no longer
   * lists as unspent is spent. A coin Electrum hasn't seen yet is left alone.
   */
  private async markSpentSilentPaymentUTXOs(): Promise<void> {
    const utxos = this.getUTXOs();
    if (utxos.length === 0) return;

    try {
      const addresses = [...new Set(utxos.map(u => u.address))];
      const [unspent, history] = await Promise.all([
        Electrum.multiGetUtxoByAddress(addresses),
        Electrum.multiGetHistoryByAddress(addresses),
      ]);

      for (const utxo of utxos) {
        const known = history[utxo.address]?.some(h => h.tx_hash === utxo.txid);
        const listed = unspent[utxo.address];
        if (known && listed && !listed.some(u => u.txid === utxo.txid && u.vout === utxo.vout)) {
          this.markUTXOAsSpent(utxo.txid, utxo.vout);
        }
      }
    } catch (error) {
      console.warn('[SP] Could not check SP coins for spends:', error);
    }
  }

  private ensurePendingInputsInitialized(): void {
    if (!this._sp_pending_inputs || !(this._sp_pending_inputs instanceof Set)) {
      this._sp_pending_inputs = new Set();
    }
  }

  private releaseUTXOsFromTx(hex: string): number {
    this.ensurePendingInputsInitialized();
    try {
      const tx = bitcoin.Transaction.fromHex(hex);
      let releasedCount = 0;

      for (const input of tx.ins) {
        const txid = Buffer.from(input.hash).reverse().toString('hex');
        const vout = input.index;
        const inputKey = `${txid}:${vout}`;

        if (this._sp_pending_inputs.delete(inputKey)) {
          releasedCount++;
        }
      }

      return releasedCount;
    } catch (error) {
      console.error('[SP] Error parsing transaction hex in releaseUTXOsFromTx:', error);
      return 0;
    }
  }

  private ensureTransactionProcessor(): void {
    if (this.transactionProcessor !== null) return;

    const seed = this.getSeed();
    this.transactionProcessor = createTransactionProcessor(seed, this.getNetworkConfig());
  }

  getSilentPaymentAddress(): string | null {
    const seed = this.getSeed();
    return getSilentPaymentAddress(seed, this.getNetworkConfig());
  }

  getSilentPaymentChangeAddress(): string {
    const seed = this.getSeed();
    return getSilentPaymentChangeAddress(seed, this.getNetworkConfig());
  }

  /**
   * The change address to hand `createTransaction` when spending from these UTXOs.
   *
   * `createTransaction` can pay the label-0 silent payment change address whatever mix of
   * inputs coin selection picks, so as soon as a silent payment coin is on offer, change goes
   * there: the post-broadcast scan picks it up and it counts toward the balance straight away.
   * Regular change from a spend that used SP coins wouldn't count until it confirms, since
   * Electrum can't see the SP inputs to net it against. Only a spend from regular coins alone
   * keeps `fallbackChangeAddress`.
   *
   * Callers that need the change address up front (e.g. to filter it out of a recipient
   * list) must use this rather than deciding for themselves.
   */
  getChangeAddressForUtxos(utxos: CreateTransactionUtxo[], fallbackChangeAddress: string): string {
    return utxos.some(isSilentPaymentUtxo) ? this.getSilentPaymentChangeAddress() : fallbackChangeAddress;
  }

  getSpendPrivateKey(): Uint8Array {
    const seed = this.getSeed();
    return getSpendPrivateKey(seed, this.getNetworkConfig());
  }

  getSpendPublicKey(): Uint8Array {
    const seed = this.getSeed();
    return getSpendPublicKey(seed, this.getNetworkConfig());
  }

  /** Every spend key this wallet can own an output under: the main one and label-0 change. */
  private getSpendKeyCandidates(): SpendKeyPair[] {
    if (!this.spendKeyCandidates) {
      const seed = this.getSeed();
      const network = this.getNetworkConfig();
      this.spendKeyCandidates = [
        { spendPriv: getSpendPrivateKey(seed, network), spendPub: getSpendPublicKey(seed, network) },
        {
          spendPriv: getSilentPaymentChangeSpendPrivateKey(seed, network),
          spendPub: getSilentPaymentChangeSpendPublicKey(seed, network),
        },
      ];
    }
    return this.spendKeyCandidates;
  }

  /**
   * Pick the spend key that actually owns this UTXO.
   *
   * A UTXO is either a normal SP receive (main spend key) or our own label-0 change
   * (labeled spend key). This is derived rather than remembered: exactly one of
   * `B_main + tweak` and `B_change + tweak` reproduces the output key, so the answer
   * verifies itself and cannot drift with stale persisted metadata.
   */
  private resolveSpendKeys(spUtxo: SilentPaymentUTXO): SpendKeyPair {
    const outputKey = Buffer.from(spUtxo.pubKey, 'hex');
    if (outputKey.length !== 32) {
      throw new Error(`UTXO ${spUtxo.txid}:${spUtxo.vout}: pubKey must be 32-byte x-only, got ${outputKey.length}`);
    }

    for (const candidate of this.getSpendKeyCandidates()) {
      const tweakedPub = ecc.pointAddScalar(candidate.spendPub, spUtxo.tweak, true);
      if (tweakedPub && outputKey.equals(Buffer.from(tweakedPub.subarray(1, 33)))) {
        return candidate;
      }
    }

    throw new Error(
      `UTXO ${spUtxo.txid}:${spUtxo.vout}: no spend key reproduces the stored output key ` +
        `(tried the main key and label-${SP_CHANGE_LABEL} change) — its tweak or pubKey is wrong`,
    );
  }

  /**
   * True when an SP UTXO matches the label-0 change spend key rather than the main one — i.e.
   * it's our own change from an SP-to-SP send, not a payment from someone else. `resolveSpendKeys`
   * throws for a UTXO whose tweak doesn't reproduce either key, which shouldn't happen for
   * anything the scanner itself just matched; treated as "not change" rather than propagated,
   * since this only affects how scanByTxid labels the output for display.
   */
  private isLabelChangeOutput(spUtxo: SilentPaymentUTXO): boolean {
    try {
      const { spendPub } = this.resolveSpendKeys(spUtxo);
      const changeSpendPub = this.getSpendKeyCandidates()[1].spendPub;
      return Buffer.from(spendPub).equals(Buffer.from(changeSpendPub));
    } catch {
      return false;
    }
  }

  /**
   * The keys it takes to spend one of our UTXOs, silent payment or regular.
   *
   * `keyPair` is the key of the UTXO's on-chain taproot output key. It signs the key-path
   * spend, and it is what BIP-352 sums when the transaction pays a silent payment, because the
   * receiver reads that key off the chain:
   * - SP: the output key is the tweaked spend key itself, so its key is `b_spend + tweak`.
   * - regular BIP-86: the output key is the internal key TapTweak-ed. Handing BIP-352 the raw
   *   BIP-32 key instead derives a silent payment its recipient can never find.
   *
   * `tapInternalKey` is the x-only key the PSBT input declares for the key-path spend.
   */
  private resolveInputKeys(utxo: CreateTransactionUtxo | Utxo): InputKeys {
    if (isSilentPaymentUtxo(utxo)) {
      const { spendPriv, spendPub } = this.resolveSpendKeys(utxo);
      const tweakedPriv = ecc.privateAdd(spendPriv, utxo.tweak);
      if (!tweakedPriv) {
        throw new Error(`UTXO ${utxo.txid}:${utxo.vout}: failed to compute tweaked private key`);
      }
      return {
        keyPair: ECPair.fromPrivateKey(Buffer.from(tweakedPriv), { compressed: true }),
        tapInternalKey: Buffer.from(spendPub.subarray(1, 33)),
      };
    }

    if (!utxo.address) {
      throw new Error(`UTXO ${utxo.txid}:${utxo.vout}: regular UTXO has no address`);
    }
    const network = this.getNetworkConfig().bitcoinjs;
    const internalKeyPair = ECPair.fromWIF(this._getWifForAddress(utxo.address), network);
    const tapInternalKey = Buffer.from(internalKeyPair.publicKey.subarray(1, 33));
    const keyPair = internalKeyPair.tweak(bitcoin.crypto.taggedHash('TapTweak', tapInternalKey));
    // wrap the Uint8Array bitcoinjs returns: the app's buffer polyfill rejects it in equals()
    const outputKey = Buffer.from(bitcoin.address.toOutputScript(utxo.address, network).subarray(2));
    if (!Buffer.from(keyPair.publicKey.subarray(1, 33)).equals(outputKey)) {
      throw new Error(`UTXO ${utxo.txid}:${utxo.vout}: our key does not reproduce the output key of ${utxo.address}`);
    }
    return { keyPair, tapInternalKey };
  }

  private getSeed(): Buffer {
    if (this.cachedSeed) return this.cachedSeed;

    const mnemonic = this.secret;
    this.cachedSeed = bip39.mnemonicToSeedSync(mnemonic, '');
    return this.cachedSeed;
  }

  private async processTransactions(transactions: IndexerTransaction[]): Promise<{ utxos: SilentPaymentUTXO[]; lastScannedBlock: number }> {
    this.ensureTransactionProcessor();

    const validTransactions = transactions.filter(tx => tx.scanTweak && tx.outputs && tx.outputs.length > 0);

    // Derive the highest block height from transactions
    const maxBlockHeight = validTransactions.reduce((max, tx) => Math.max(max, tx.blockHeight), this.lastScannedBlock);

    const newUTXOs = await this.transactionProcessor!.processBatch(validTransactions, () => this.cancelScanCallbackScan);

    return {
      utxos: newUTXOs,
      lastScannedBlock: maxBlockHeight,
    };
  }

  private commitUTXOs(utxos: SilentPaymentUTXO[], newLastScannedBlock: number): number {
    let addedCount = 0;
    let coinsChanged = false;

    for (const utxo of utxos) {
      const change = this.addUTXO(utxo);
      if (change === 'added') addedCount++;
      if (change !== null) coinsChanged = true;
    }

    // Always update lastScannedBlock to track progress, even if no UTXOs found
    if (newLastScannedBlock > this.lastScannedBlock) {
      this.lastScannedBlock = newLastScannedBlock;
    }

    // New coins, or a coin's block details filled in: both change what the transaction list shows, and only a
    // new `wallets` from this callback rebuilds it (the saves below don't)
    if (coinsChanged) {
      this.onBalanceChangeCallback?.();
    }

    // Coins found are saved at once; progress alone now and then (see PROGRESS_PERSIST_INTERVAL_MS),
    // and once more where the scan ends (scanForPayments).
    const now = Date.now();
    if (newLastScannedBlock > 0 && (coinsChanged || now - this._lastProgressPersistAt >= PROGRESS_PERSIST_INTERVAL_MS)) {
      this._lastProgressPersistAt = now;
      this.onPersistCallback?.();
    }

    return addedCount;
  }

  cancelScan(): void {
    this.cancelScanCallbackScan = true;
    // unblock any pending pause so the scan loop can exit cleanly
    this._clearPause();
    // NOTE: intentionally do NOT call disconnectIndexer() here. The indexer is an app-wide
    // singleton initialised once in App.tsx; nulling it on a per-wallet cancel/delete leaves
    // the whole app without an indexer until restart (e.g. a subsequent wallet import throws
    // "Silent Payment Indexer not initialized"). cancelScan stops the scan loop via the cancel
    // flag below; it must not tear down the shared indexer.
    this.stopPolling();
    this._emitScanState('idle', IDLE_SCAN_STATE);
  }

  isScanActive(): boolean {
    return this.activeScanPromise !== null;
  }

  /**
   * Cancel and wait for the scan loop to unwind. `cancelScan` only raises a flag that the loop
   * polls between batches, so callers that are about to repoint the indexer at another chain
   * must await this — otherwise an in-flight batch commits the previous chain's UTXOs after the
   * switch.
   */
  async cancelScanAndWait(): Promise<void> {
    this.cancelScan();
    try {
      await this.activeScanPromise;
    } catch (error) {
      console.warn('[SP] Scan ended with an error while being cancelled:', error);
    }
  }

  /**
   * Checks again in `delayMs`, in place of any check already due. Each check's end schedules the next (see
   * _onCheckSucceeded and _onCheckFailed), so the wait is counted from the last check, whoever started it.
   */
  private _schedulePoll(delayMs: number): void {
    this.stopPolling();
    // a cancelled wallet stays stopped: its chain may no longer be the one the indexer serves
    if (this.cancelScanCallbackScan) return;

    this._pollTimer = setTimeout(() => {
      this._pollTimer = null;
      this.scanForPayments().catch(error => {
        console.warn('[SP] Polling scan failed:', error instanceof Error ? error.message : error);
      });
    }, delayMs);
  }

  private stopPolling(): void {
    if (this._pollTimer !== null) {
      clearTimeout(this._pollTimer);
      this._pollTimer = null;
    }
  }

  /**
   * Scan forward for silent payments (from wallet birth/last scan to latest block).
   * This is called when the user refreshes or opens the wallet.
   * Uses incremental scanning - only scans blocks since last scan.
   * Respects wallet birth height - will not scan blocks before the wallet was created.
   *
   * Thread-safe: If a scan is already in progress, returns the existing promise to avoid redundant work.
   * Can be cancelled using cancelScan() method.
   *
   * @param {ScanProgressCallback} onProgress - Optional callback for progress updates
   * @param {boolean} forceFullScan - Force a full scan ignoring lastScannedBlock (default: false)
   * @returns {Promise<number>} - Number of new UTXOs found. Rejects when the scan fails, or can't start
   * because the wallet's birth height is still being looked up.
   */
  async scanForPayments(onProgress?: ScanProgressCallback, forceFullScan: boolean = false): Promise<number> {
    if (this.cancelScanCallbackScan) {
      return 0;
    }

    if (this.activeScanPromise !== null) {
      return this.activeScanPromise;
    }

    this.cancelScanCallbackScan = false;
    const scannedFrom = this.lastScannedBlock;
    this.activeScanPromise = this.performScan(onProgress, forceFullScan);

    let result: number;
    try {
      result = await this.activeScanPromise;
    } finally {
      // progress is saved only now and then while a scan runs (see commitUTXOs): save where it ended
      if (this.lastScannedBlock !== scannedFrom) this.onPersistCallback?.();
      // Cleared once the scan itself settles, before the spent check below. The state reads idle (or
      // error) by then, so a check started now must run rather than join this one.
      this.activeScanPromise = null;
      // A pause can outlive its scan: one that failed while paused, or one paused before it got going and then
      // found nothing to scan. Left behind, it would hold up the next scan for good.
      this._clearPause();
      // don't cancelScanCallbackScan here — if cancelScan() was called during this scan,
      // the flag must stay true so subsequent calls to scanForPayments() exit early.
    }

    // a cancelled wallet's chain may have been switched away from, so Electrum may serve another one
    if (!this.cancelScanCallbackScan) {
      await this._checkSpends();
    }
    return result;
  }

  /** markSpentSilentPaymentUTXOs, joining one already running, waited on for ELECTRUM_WAIT_MS at most. */
  private _checkSpends(): Promise<void> {
    this._activeSpentCheck ??= this.markSpentSilentPaymentUTXOs().finally(() => {
      this._activeSpentCheck = null;
    });
    return settleWithin(this._activeSpentCheck, ELECTRUM_WAIT_MS);
  }

  private async performScan(onProgress?: ScanProgressCallback, forceFullScan: boolean = false): Promise<number> {
    this._scanStartTime = Date.now();
    this._scanSamples = [];
    this._lastProgressEmitTime = 0;

    try {
      const indexer = getDefaultIndexer();
      const latestHeight = (await indexer.getLatestBlockHeight()).height;

      if (latestHeight <= 0) {
        throw new Error(`Invalid latest block height: ${latestHeight}`);
      }

      if (!(await this._resolvePendingBirthHeight(indexer, latestHeight))) {
        // birth height still unknown, so there is no correct range to scan yet: nothing was checked
        throw new Error(BIRTH_HEIGHT_PENDING);
      }

      // After the pending-birth resolution above, which may have just moved `_birthHeight`.
      const startHeight = !forceFullScan && this.lastScannedBlock > 0 ? this.lastScannedBlock + 1 : this.getEffectiveBirthHeight();
      const endHeight: number = latestHeight;

      if (startHeight > endHeight) {
        // Nothing new is still a successful check: clear any error an earlier one left, and keep
        // watching for the next block.
        this._settle('idle');
        this._onCheckSucceeded(true);
        return 0;
      }

      // A pause can land before the scan gets here (pauseScan only needs the scan to exist): it then starts paused,
      // as it says, rather than reading as scanning while it waits.
      this._emitScanState(this._scanPaused ? 'paused' : 'scanning', {
        startedAt: this._scanStartTime,
        progress: null,
        eta: null,
        etaComputedAt: null,
        error: null,
      });

      let totalUTXOsAdded = 0;

      const wrappedProgress: ScanProgressCallback = async progress => {
        await this._waitIfPaused();
        if (this.activeScanPromise === null || this.cancelScanCallbackScan) return;

        this._scanSamples.push({ t: Date.now(), percent: progress.percentComplete });
        if (this._scanSamples.length > SCAN_ETA_ROLLING_WINDOW) {
          this._scanSamples.shift();
        }

        // Estimate ETA from the recent throughput (percent/ms) over the rolling window,
        // not a raw batch count: time spanned vs. percent gained between the oldest and
        // newest samples gives the current scan rate, which we extrapolate to 100%.
        let eta: number | null = null;
        let etaComputedAt: number | null = null;
        if (this._scanSamples.length >= 2) {
          const oldest = this._scanSamples[0];
          const newest = this._scanSamples[this._scanSamples.length - 1];
          const elapsedMs = newest.t - oldest.t;
          const percentGained = newest.percent - oldest.percent;
          if (elapsedMs > 0 && percentGained > 0) {
            const msPerPercent = elapsedMs / percentGained;
            const remainingPercent = 100 - progress.percentComplete;
            eta = Math.round(msPerPercent * remainingPercent);
            etaComputedAt = newest.t;
          }
        }

        const now = Date.now();
        const isComplete = progress.percentComplete >= 100;
        const statusChanged = this._scanState.status !== 'scanning';
        const throttleElapsed = now - this._lastProgressEmitTime >= SCAN_PROGRESS_THROTTLE_MS;

        if (isComplete || statusChanged || throttleElapsed) {
          this._lastProgressEmitTime = now;
          this._emitScanState('scanning', { progress, eta, etaComputedAt });
        }

        if (onProgress) {
          await onProgress(progress);
        }
      };

      await indexer.scanForwardWithCallback(
        startHeight,
        endHeight,
        async (transactions, rangeEnd) => {
          if (this.cancelScanCallbackScan) {
            throw new Error('SCAN_CANCELLED');
          }

          await this._waitIfPaused();
          if (this.cancelScanCallbackScan) throw new Error('SCAN_CANCELLED');

          const result = await this.processTransactions(transactions);
          // rangeEnd, not the highest tx height: the whole range was queried, so it is all scanned
          const addedCount = this.commitUTXOs(result.utxos, Math.max(result.lastScannedBlock, rangeEnd));
          totalUTXOsAdded += addedCount;

          return addedCount;
        },
        wrappedProgress,
        () => this.cancelScanCallbackScan,
      );

      this._settle('idle');
      this._onCheckSucceeded(this.lastScannedBlock >= latestHeight);

      return totalUTXOsAdded;
    } catch (error: any) {
      if (error.message === 'SCAN_CANCELLED') {
        this._settle('idle');
        return 0;
      }

      if (error.message === BIRTH_HEIGHT_PENDING) {
        // Only refreshes and checks retry the lookup, not polls: three failed lookups fall back to scanning
        // from activation, and polls would use them up within minutes.
        this.stopPolling();
      } else {
        this._onCheckFailed();
      }

      if (error.message?.includes('not initialized')) {
        this._settle('error', 'Silent Payment Indexer not initialized.');
        throw new Error('Silent Payment Indexer not initialized. Please configure the indexer first.');
      }

      this._settle('error', error.message ?? 'Unknown scan error');
      throw error;
    }
  }

  /**
   * Instant detection of a payment a sender told us about: finds our silent payment outputs in a
   * transaction that may still be in the mempool, using the scan tweak the sender computed.
   *
   * Nothing from the message is trusted. The transaction comes from the supplied `hex` only if it
   * hashes to `txid` (a mismatch throws), otherwise from Electrum, which serves mempool
   * transactions. The tweak is only a scanner input: a wrong one matches nothing, and a match means
   * we hold the key to spend that very output. A hash-verified `hex` Electrum has not seen is
   * rebroadcast, best effort.
   *
   * Matches are stored as height-0 (pending) coins through the same de-duplicating `addUTXO` the
   * block scan uses, so the later confirmed record fills in the height instead of adding a twin.
   * `lastScannedBlock` is deliberately left alone: this is one transaction, not a range.
   */
  async detectUnconfirmedPayment(params: { txid: string; tweak: string; hex?: string }): Promise<DetectedPayment> {
    const { txid, tweak, hex } = params;
    if (!/^[0-9a-f]{64}$/.test(txid) || !/^0[23][0-9a-f]{64}$/.test(tweak))
      throw new Error('detectUnconfirmedPayment: malformed txid or tweak');

    // A tweak that is not even a curve point cannot match anything: answer "not found" rather than
    // feed the scanner something it throws on, or spend a network round trip on it.
    if (!ecc.isPoint(Buffer.from(tweak, 'hex'))) return { found: false, outputs: [], totalValue: 0, confirmations: 0 };

    let rawHex = hex;
    if (rawHex !== undefined && bitcoin.Transaction.fromHex(rawHex).getId() !== txid) {
      throw new Error('detectUnconfirmedPayment: transaction hex does not hash to the txid');
    }

    let confirmations = 0;
    let known = false;
    try {
      const fetched = (await Electrum.multiGetTransactionByTxid([txid], true))[txid];
      if (fetched) {
        known = true;
        confirmations = fetched.confirmations ?? 0;
        if (rawHex === undefined) rawHex = (await Electrum.multiGetTransactionByTxid([txid], false))[txid];
      }
    } catch (error) {
      console.warn('[SP] detectUnconfirmedPayment: Electrum lookup failed:', error);
    }

    if (!known && hex !== undefined) {
      // The sender's broadcast may not have reached our server yet; ours is verified, so help it along.
      Electrum.broadcastV2(hex).catch(error =>
        console.log('[SP] detectUnconfirmedPayment: rebroadcast ignored:', String(error?.message ?? error)),
      );
    }
    if (rawHex === undefined) return { found: false, outputs: [], totalValue: 0, confirmations: 0 };

    const tx = bitcoin.Transaction.fromHex(rawHex);
    if (tx.getId() !== txid) throw new Error('detectUnconfirmedPayment: fetched transaction does not match the txid');

    const outputs: IndexerTransaction['outputs'] = [];
    tx.outs.forEach((out, vout) => {
      if (out.script.length === 34 && out.script[0] === 0x51 && out.script[1] === 0x20) {
        outputs.push({
          transactionId: txid,
          vout,
          pubKey: Buffer.from(out.script.subarray(2)).toString('hex'),
          value: Number(out.value),
          isSpent: false,
        });
      }
    });
    if (outputs.length === 0) return { found: false, outputs: [], totalValue: 0, confirmations };

    const indexerTx: IndexerTransaction = {
      id: txid,
      blockHeight: 0,
      blockHash: '',
      blockTime: Math.floor(Date.now() / 1000),
      scanTweak: tweak,
      outputs,
    };
    const { utxos } = await this.processTransactions([indexerTx]);

    let added = false;
    for (const utxo of utxos) {
      if (this.addUTXO(utxo)) added = true;
    }
    if (added) {
      this.onBalanceChangeCallback?.();
      this.onPersistCallback?.();
    }

    const owned: OwnedOutput[] = utxos.map(utxo => ({
      vout: utxo.vout,
      value: utxo.value,
      kind: 'silent-payment' as const,
      isChange: this.isLabelChangeOutput(utxo),
    }));
    return { found: owned.length > 0, outputs: owned, totalValue: owned.reduce((sum, o) => sum + o.value, 0), confirmations };
  }

  /**
   * Answers "did this txid pay me?" by detecting owned outputs directly from the transaction,
   * on both the Silent Payment side (indexer) and the regular-address side (Electrum), then
   * merging what each side found. Detection never depends on the wallet already having synced
   * the paying address; the regular branch only triggers a wallet sync once it has confirmed
   * there's something to ingest.
   */
  async scanByTxid(txid: string): Promise<ScanByTxidResult> {
    let spOutputs: OwnedOutput[] = [];
    let spConfirmations = 0;
    let spFailed = false;
    try {
      const sp = await this.scanTxidForSilentPayment(txid);
      spOutputs = sp.outputs;
      spConfirmations = sp.confirmations;
    } catch (error) {
      spFailed = true;
      console.warn('[SP] scanByTxid: silent payment branch failed:', error);
    }

    let regularOutputs: OwnedOutput[] = [];
    let regularConfirmations: number | null = null;
    let regularFailed = false;
    try {
      // Sequential on purpose: this only calls fetchUtxo() (via ingestRegularOutputs) after the
      // SP branch above has finished committing, so its snapshot-restore of SP UTXOs can't race
      // a concurrent SP write.
      const detected = await this.detectRegularOutputs(txid);
      if (detected) {
        regularConfirmations = detected.confirmations;
        if (detected.outputs.length > 0) {
          await this.ingestRegularOutputs(detected.outputs);
          regularOutputs = detected.outputs.map(({ index, ...output }) => output);
        }
      }
    } catch (error) {
      regularFailed = true;
      console.warn('[regular] scanByTxid: regular payment branch failed:', error);
    }

    const merged = new Map<number, OwnedOutput>();
    for (const output of [...spOutputs, ...regularOutputs]) {
      merged.set(output.vout, output);
    }
    const outputs = Array.from(merged.values());
    const totalValue = outputs.reduce((sum, output) => sum + output.value, 0);
    // Prefer Electrum's real confirmations (the regular-branch lookup runs regardless of
    // ownership) over the SP branch's indexer-height-diff approximation.
    const confirmations = regularConfirmations ?? spConfirmations;

    return {
      found: outputs.length > 0,
      outputs,
      totalValue,
      confirmations,
      bothBranchesFailed: spFailed && regularFailed,
    };
  }

  private async scanTxidForSilentPayment(txid: string): Promise<{ outputs: OwnedOutput[]; confirmations: number }> {
    const indexer = getDefaultIndexer();
    const [response, tipResponse] = await Promise.all([indexer.getTransactionByTxid(txid), indexer.getLatestBlockHeight()]);
    const tx = response.transaction;

    const result = await this.processTransactions([tx]);

    // Deliberately not commitUTXOs(): this is a single-txid lookup, not a range scan, so it must
    // not move lastScannedBlock forward (that would let a later forward scan skip over blocks
    // that were never actually scanned) or persist when nothing new was found.
    let coinsChanged = false;
    for (const utxo of result.utxos) {
      if (this.addUTXO(utxo) !== null) {
        coinsChanged = true;
      }
    }

    if (coinsChanged) {
      this.onBalanceChangeCallback?.();
      this.onPersistCallback?.();
    }

    const confirmations = tx.blockHeight > 0 ? Math.max(tipResponse.height - tx.blockHeight + 1, 0) : 0;

    return {
      outputs: result.utxos.map(utxo => ({
        vout: utxo.vout,
        value: utxo.value,
        kind: 'silent-payment' as const,
        isChange: this.isLabelChangeOutput(utxo),
      })),
      confirmations,
    };
  }

  /**
   * Looks the txid up directly on Electrum and checks each output's address against this
   * wallet's derived (external + change) addresses. Read-only: never touches wallet state.
   * Returns null only if Electrum doesn't know the txid at all.
   */
  private async detectRegularOutputs(txid: string): Promise<{ outputs: RegularOutputMatch[]; confirmations: number } | null> {
    const result = await Electrum.multiGetTransactionByTxid([txid], true);
    const tx = result[txid];
    if (!tx) return null;

    const outputs: RegularOutputMatch[] = [];
    for (const vout of tx.vout) {
      const address = vout.scriptPubKey?.addresses?.[0];
      if (!address) continue;
      const owned = this.findAddressIndex(address);
      if (!owned) continue;
      outputs.push({
        vout: vout.n,
        value: new BigNumber(vout.value).multipliedBy(100000000).toNumber(), // verbose value is BTC
        kind: 'regular',
        address,
        isChange: owned.internal,
        index: owned.index,
      });
    }

    return { outputs, confirmations: tx.confirmations };
  }

  /**
   * Brings detected regular outputs into the wallet: advances the discovery frontier past the
   * matched address(es), then runs the normal balance/tx/utxo sync so the payment shows up in
   * getTransactions() and becomes spendable.
   */
  private async ingestRegularOutputs(outputs: RegularOutputMatch[]): Promise<void> {
    for (const output of outputs) {
      if (output.isChange) {
        this.next_free_change_address_index = Math.max(this.next_free_change_address_index, output.index + 1);
      } else {
        this.next_free_address_index = Math.max(this.next_free_address_index, output.index + 1);
      }
    }

    // fetchUtxo() only queries addresses with a known balance, so fetchBalance() must run first.
    await super.fetchBalance();
    // super, not this.fetchTransactions(): the SP branch already ran earlier in this scanByTxid
    // call, so re-triggering scanForSilentPayments() here would just be a redundant SP scan.
    await super.fetchTransactions();
    await this.fetchUtxo();

    this.onBalanceChangeCallback?.();
    this.onPersistCallback?.();
  }

  async fetchUtxo(): Promise<void> {
    const spUtxos = this.getSilentPaymentUTXOs();

    try {
      await super.fetchUtxo();
    } catch (error) {
      console.warn('[SP] super.fetchUtxo failed:', error);
    } finally {
      // Restore SP UTXOs
      const existingKeys = new Set(this._utxo.map(u => `${u.txid}:${u.vout}`));
      let restoredCount = 0;

      for (const utxo of spUtxos) {
        const key = `${utxo.txid}:${utxo.vout}`;
        if (!existingKeys.has(key)) {
          this._utxo.push(utxo);
          restoredCount++;
        }
      }

      if (restoredCount > 0) {
        this.invalidateUTXOCache();
      }
    }
  }

  async fetchBalance(): Promise<void> {
    await super.fetchBalance();
  }

  /**
   * Starts the silent payment scan without waiting for it: a refresh holds a lock and gives up after
   * 30s, and a catch-up scan can run far longer. checkForPayments waits for it.
   */
  async fetchTransactions(): Promise<void> {
    try {
      await super.fetchTransactions();
    } catch (regularError) {
      console.error('[SP] Error fetching regular transactions:', regularError);
    }

    this.scanForSilentPayments();
  }

  private async scanForSilentPayments(): Promise<void> {
    if (this.cancelScanCallbackScan) {
      return;
    }

    try {
      await this.scanForPayments();
    } catch (spError: any) {
      if (spError?.message !== 'SCAN_CANCELLED') {
        console.warn('[SP] Scan failed:', spError?.message || spError);
      }
    }
  }

  /**
   * "Check for payments now", for a screen that shows the check running and then its outcome, where
   * fetchTransactions only starts the scan. Syncs the regular addresses and scans side by side
   * (joining a scan already in flight rather than starting another), and settles once both have.
   * Resolves with the new silent payment outputs. Rejects when nothing was checked: the scan failed,
   * couldn't start because the birth height is still being looked up, or was cancelled. A failed
   * Electrum sync is only logged, as in fetchTransactions: it says nothing about the scan. Side by side
   * is safe because the regular sync never touches _utxo, the one piece of state the scan shares, which
   * is also why fetchUtxo has no place here.
   */
  checkForPayments(): Promise<number> {
    if (this.cancelScanCallbackScan) {
      // stopped, for a deleted wallet or a chain switched away from: reporting it checked would be untrue
      return Promise.reject(new Error('SCAN_CANCELLED'));
    }

    this._activeCheck ??= this._runCheck().finally(() => {
      this._activeCheck = null;
    });
    return this._activeCheck;
  }

  private async _runCheck(): Promise<number> {
    const regular = this._syncRegularAddresses();
    try {
      const found = await this.scanForPayments();
      // a cancel ends the scan quietly, as if there were nothing to scan: the check still didn't happen
      if (this.cancelScanCallbackScan) throw new Error('SCAN_CANCELLED');
      return found;
    } finally {
      await settleWithin(regular, ELECTRUM_WAIT_MS);
    }
  }

  /**
   * The regular addresses' half of a payment check: what a refresh does for them. Joins one already
   * running, so checks a dead connection leaves waiting don't pile up their requests. Never rejects.
   */
  private _syncRegularAddresses(): Promise<void> {
    this._activeRegularSync ??= this._runRegularSync().finally(() => {
      this._activeRegularSync = null;
    });
    return this._activeRegularSync;
  }

  private async _runRegularSync(): Promise<void> {
    const before = this._regularSyncSnapshot();
    try {
      // first, as a refresh does: fetchTransactions only fetches addresses whose cached balance or
      // history suggests a change, so it alone would miss a new payment to an address already used
      await this.fetchBalance();
      await super.fetchTransactions();
    } catch (error) {
      console.warn('[SP] Regular sync during a payment check failed:', error);
    }

    // Nothing else would show what it fetched, or save it. Usually that's nothing new, and then neither runs:
    // one re-renders every screen reading the wallets, the other writes every wallet, both on the JS thread.
    if (this._regularSyncSnapshot() !== before) {
      this.onBalanceChangeCallback?.();
      this.onPersistCallback?.();
    }
  }

  /**
   * What a regular sync can change that a screen shows: how far the addresses go, each one's balance, and each
   * transaction with its confirmations (a row counts them up to 7).
   */
  private _regularSyncSnapshot(): string {
    const parts: unknown[] = [this.next_free_address_index, this.next_free_change_address_index];
    for (const balances of [this._balances_by_external_index, this._balances_by_internal_index]) {
      for (const [index, { c, u }] of Object.entries(balances)) parts.push(index, c, u);
    }
    for (const txsByIndex of [this._txs_by_external_index, this._txs_by_internal_index]) {
      for (const [index, txs] of Object.entries(txsByIndex)) {
        for (const tx of txs) parts.push(index, tx.txid, tx.confirmations);
      }
    }
    return parts.join();
  }

  getUTXOs(): SilentPaymentUTXO[] {
    const allSpUtxos = this.getSilentPaymentUTXOs();
    const unspentUtxos = allSpUtxos.filter(u => !u.isSpent);
    return unspentUtxos;
  }

  /**
   * Get only regular (non-SP) UTXOs from the wallet.
   * Filters out Silent Payment UTXOs to avoid duplicates.
   */
  private getRegularUtxos(): Utxo[] {
    if (this._utxo.length === 0) {
      return this.getDerivedUtxoFromOurTransaction();
    }
    // Filter out SP UTXOs - they have a 'tweak' property
    return this._utxo.filter(u => !('tweak' in u));
  }

  /**
   * override parent's getUtxo() to include both regular UTXOs and SP UTXOs.
   * ensures coin control and transaction creation have access to all available UTXOs.
   * IMPORTANT: We separate regular and SP UTXOs to avoid duplicates.
   */
  getUtxo(respectFrozen = false): Utxo[] {
    const spUtxos = this.getUTXOs(); // unspent SP UTXOs only
    let regularUtxos = this.getRegularUtxos();

    if (!respectFrozen) {
      regularUtxos = regularUtxos.filter(({ txid, vout }) => !this.getUTXOMetadata(txid, vout).frozen);
    }

    // Combine regular UTXOs with SP UTXOs (no duplicates since they're from different sources)
    return [...regularUtxos, ...spUtxos];
  }

  getBalance(): number {
    const regularBalance = super.getBalance();
    // Only add SP balance - regular balance is already computed by parent
    const unspentSpUtxos = this.getUTXOs();
    const silentPaymentBalance = unspentSpUtxos.reduce((sum, utxo) => sum + utxo.value, 0);

    return regularBalance + silentPaymentBalance;
  }

  /**
   * Where scanning actually starts: the wallet's own birth height, floored at the chain's BIP-352
   * activation height. On mainnet that floor skips ~840k blocks predating the spec; the test
   * chains deliberately have no floor, so a fresh wallet there scans from genesis — see
   * `bip352ActivationHeight` in `modules/network.ts`.
   */
  getEffectiveBirthHeight(): number {
    return Math.max(this._birthHeight, this.getNetworkConfig().bip352ActivationHeight);
  }

  setBirthHeight(height: number): void {
    this.updateBirthHeight(height);
  }

  /**
   * Set the wallet's birth height. `pendingTimestamp` defers the real height to the first scan
   * that reaches the indexer; taking both here keeps them from being set in the wrong order.
   */
  updateBirthHeight(height: number, { resetScan = false, pendingTimestamp = null }: UpdateBirthHeightOptions = {}): void {
    if (!Number.isInteger(height) || height < 0) {
      throw new Error(`Invalid birth height: ${height}`);
    }

    this._birthHeight = height;
    this._birthTimestamp = pendingTimestamp;
    this._birthResolutionFailures = 0;

    if (resetScan) {
      this.lastScannedBlock = 0;
    }
  }

  getPendingBirthTimestamp(): number | null {
    return this._birthTimestamp;
  }

  /**
   * Turn a deferred birth timestamp into a real height now that the indexer is reachable.
   * Returns false when the height is still unknown and the caller must not scan.
   */
  private async _resolvePendingBirthHeight(indexer: SilentPaymentIndexer, latestHeight: number): Promise<boolean> {
    if (this._birthTimestamp === null) return true;

    try {
      const { blockHeight } = await indexer.getBlockHeightByTimestamp(this._birthTimestamp);
      if (!Number.isInteger(blockHeight)) {
        throw new Error(`Invalid block height for timestamp ${this._birthTimestamp}: ${blockHeight}`);
      }

      this.updateBirthHeight(clampBirthHeight(blockHeight, latestHeight, this.getNetworkConfig().bip352ActivationHeight), {
        resetScan: true,
      });
      this.onPersistCallback?.();
      return true;
    } catch (error) {
      this._birthResolutionFailures++;
      this.onPersistCallback?.();
      if (this._birthResolutionFailures < BIRTH_RESOLUTION_MAX_ATTEMPTS) {
        console.warn(
          `[SP] Birth height resolution failed (${this._birthResolutionFailures}/${BIRTH_RESOLUTION_MAX_ATTEMPTS}), skipping scan:`,
          error,
        );
        return false;
      }

      // stop deferring rather than leave the wallet permanently unscannable: pay the one-off cost
      // of scanning from whatever height we have (BIP-352 activation, at worst).
      console.warn('[SP] Giving up on birth height resolution, scanning from the fallback height:', error);
      this.updateBirthHeight(this._birthHeight, { resetScan: true });
      this.onPersistCallback?.();
      return true;
    }
  }

  getTransactions(): Transaction[] {
    // Include ALL UTXOs (both spent and unspent) so incoming SP transactions appear in the list
    const utxos = this.getSilentPaymentUTXOs();
    const utxosByOutpoint = new Map(utxos.map(utxo => [`${utxo.txid}:${utxo.vout}`, utxo]));
    const spSpendingTxids = new Set(this._sp_spending_txs.map(tx => tx.txid));
    const ownership: Ownership = {
      spUtxosByOutpoint: utxosByOutpoint,
      regularAddressChains: this.getRegularAddressChains(),
      broadcastHere: spSpendingTxids,
    };

    // Electrum values a transaction by our BIP-86 addresses alone, so one that also spends or
    // creates SP coins (a spend mixing both kinds, say) comes back with only its regular side.
    // Fold the SP side in, on a copy: the parent hands out its cached objects and recomputes
    // their value on every call.
    const regularTransactions = super.getTransactions().map(tx => {
      let spValue = 0;
      for (const input of tx.inputs) {
        spValue -= utxosByOutpoint.get(`${input.txid}:${input.vout}`)?.value ?? 0;
      }
      for (const output of tx.outputs) {
        spValue += utxosByOutpoint.get(`${tx.txid}:${output.n}`)?.value ?? 0;
      }
      // Electrum's verbose output values are in BTC
      const selfTransfer = this.findSelfTransfer(tx, ownership, btc => new BigNumber(btc).multipliedBy(100000000).toNumber());
      if (spValue === 0 && !selfTransfer) return tx;
      return { ...tx, value: (tx.value ?? 0) + spValue, ...(selfTransfer && { selfTransfer }) };
    });

    // A transaction Electrum knows about is listed once, from its row: that one carries real
    // confirmations, which our own records never get.
    const regularTxids = new Set(regularTransactions.map(tx => tx.txid));
    const spSpendingTransactions = this._sp_spending_txs
      .filter(tx => !regularTxids.has(tx.txid))
      .map(tx => {
        // our own records keep output values in sats
        const selfTransfer = this.findSelfTransfer(tx, ownership, sats => sats);
        return selfTransfer ? { ...tx, selfTransfer } : tx;
      });

    const txMap = new Map<string, SilentPaymentUTXO[]>();

    for (const utxo of utxos) {
      if (!txMap.has(utxo.txid)) {
        txMap.set(utxo.txid, []);
      }
      txMap.get(utxo.txid)!.push(utxo);
    }

    // Create incoming SP transactions (receiving payments)
    const spIncomingTransactions: Transaction[] = [];

    for (const [txid, utxoGroup] of txMap) {
      if (regularTxids.has(txid) || spSpendingTxids.has(txid)) {
        continue;
      }
      const totalValue = utxoGroup.reduce((sum, utxo) => sum + utxo.value, 0);
      const firstUtxo = utxoGroup[0];

      spIncomingTransactions.push({
        txid,
        hash: txid,
        version: 2,
        size: 0,
        vsize: 0,
        weight: 0,
        locktime: 0,
        value: totalValue,
        confirmations: 7, // FIXME: dont assume stuff
        blockhash: firstUtxo.blockHash,
        time: firstUtxo.blockTime,
        blocktime: firstUtxo.blockTime,
        timestamp: firstUtxo.blockTime,
        inputs: [], // inputs are not tracked by the indexer
        outputs: utxoGroup.map((utxo, index) => ({
          value: utxo.value,
          n: utxo.vout,
          scriptPubKey: {
            asm: '',
            hex: utxo.pubKey,
            reqSigs: 1,
            type: 'witness_v1_taproot',
            addresses: [utxo.silentPaymentAddress || ''],
          },
        })),
      });
    }

    // Include spending transactions (when we spend SP UTXOs)
    // These have negative value since money is leaving our wallet
    const allTransactions = [...regularTransactions, ...spIncomingTransactions, ...spSpendingTransactions];

    allTransactions.sort((a, b) => {
      const timeA = a.timestamp || a.blocktime || 0;
      const timeB = b.timestamp || b.blocktime || 0;
      return timeB - timeA;
    });

    return allTransactions;
  }

  /** Each of our BIP-86 addresses the parent's getTransactions counts as ours, by chain. */
  private getRegularAddressChains(): Map<string, 'receive' | 'change'> {
    const chains = new Map<string, 'receive' | 'change'>();
    for (let c = 0; c < this.next_free_address_index + 1; c++) chains.set(this._getExternalAddressByIndex(c), 'receive');
    for (let c = 0; c < this.next_free_change_address_index + 1; c++) chains.set(this._getInternalAddressByIndex(c), 'change');
    return chains;
  }

  /**
   * What a transaction spending our own coins paid back to an address of ours that isn't change:
   * our silent payment address (an output under the main spend key, not label-0 change) or one of
   * our BIP-86 receive addresses. Undefined for anything else, including a spend whose only
   * outputs of ours are change.
   */
  private findSelfTransfer(
    tx: Transaction,
    ownership: Ownership,
    outputValueToSats: (value: number) => number,
  ): Transaction['selfTransfer'] {
    const { spUtxosByOutpoint, regularAddressChains } = ownership;
    const spendsOurCoins = tx.inputs.some(input => {
      const address = input.addresses?.[0] ?? input.address;
      return spUtxosByOutpoint.has(`${input.txid}:${input.vout}`) || (address !== undefined && regularAddressChains.has(address));
    });
    if (!spendsOurCoins) return undefined;

    let value = 0;
    let address: string | undefined;
    for (const output of tx.outputs) {
      const spUtxo = spUtxosByOutpoint.get(`${tx.txid}:${output.n}`);
      const outputAddress = output.scriptPubKey?.addresses?.[0];
      const paysUs = spUtxo
        ? !this.isSpChange(tx, spUtxo, ownership)
        : outputAddress !== undefined && regularAddressChains.get(outputAddress) === 'receive';
      if (!paysUs) continue;
      value += spUtxo ? spUtxo.value : outputValueToSats(output.value);
      address ??= outputAddress;
    }
    return value > 0 ? { value, address } : undefined;
  }

  /**
   * Whether an SP output of ours in `tx` is label-0 change. isLabelChangeOutput can tell for what
   * the indexer finds, but not for what the post-broadcast scan stored: that keeps change under the
   * main spend key, with the label folded into the tweak, so it reads as a payment. A spend sent
   * from this device is scanned again here instead.
   */
  private isSpChange(tx: Transaction, utxo: SilentPaymentUTXO, ownership: Ownership): boolean {
    const outpoint = `${utxo.txid}:${utxo.vout}`;
    if (!this.spChangeByOutpoint.has(outpoint)) {
      if (ownership.broadcastHere.has(tx.txid)) {
        this.findChangeByScanning(tx, ownership)?.forEach((isChange, vout) => this.spChangeByOutpoint.set(`${tx.txid}:${vout}`, isChange));
      }
      if (!this.spChangeByOutpoint.has(outpoint)) this.spChangeByOutpoint.set(outpoint, this.isLabelChangeOutput(utxo));
    }
    return this.spChangeByOutpoint.get(outpoint)!;
  }

  /**
   * Which of our SP outputs in `tx` are label-0 change, by vout, found as BIP-352 scanning finds
   * them: the shared secret from the sum of the input keys, then for k = 0, 1, … the output the
   * main and the change spend key each get. Undefined unless every input is one of our coins, since
   * the secret takes all of their private keys.
   */
  private findChangeByScanning(tx: Transaction, ownership: Ownership): Map<number, boolean> | undefined {
    const { spUtxosByOutpoint, regularAddressChains } = ownership;
    try {
      const inputPrivKeys: PrivateKey[] = [];
      for (const input of tx.inputs) {
        const address = input.addresses?.[0] ?? input.address;
        const coin: Utxo | undefined =
          spUtxosByOutpoint.get(`${input.txid}:${input.vout}`) ??
          (address !== undefined && regularAddressChains.has(address)
            ? { txid: input.txid, vout: input.vout, address, value: 0, height: 0 }
            : undefined);
        if (!coin) return undefined;
        const { keyPair } = this.resolveInputKeys(coin);
        inputPrivKeys.push({ key: Buffer.from(keyPair.privateKey!).toString('hex'), isXOnly: true });
      }
      if (inputPrivKeys.length === 0) return undefined;

      const sumOfInputPubKeys = ecc.pointFromScalar(calculateSumOfPrivateKeys(inputPrivKeys), true);
      if (!sumOfInputPubKeys) return undefined;
      const inputHash = createInputHash(sumOfInputPubKeys, findSmallestOutpoint(tx.inputs.map(({ txid, vout }) => ({ txid, vout }))));
      const scanPrivateKey = getScanPrivateKey(this.getSeed(), this.getNetworkConfig());
      const sharedSecret = ecc.pointMultiply(ecc.pointMultiply(sumOfInputPubKeys, inputHash, true)!, scanPrivateKey, true)!;
      const [main, change] = this.getSpendKeyCandidates();

      // our SP outputs in this tx, by x-only output key
      const unmatched = new Map<string, number>();
      for (const output of tx.outputs) {
        const utxo = spUtxosByOutpoint.get(`${tx.txid}:${output.n}`);
        if (utxo) unmatched.set(utxo.pubKey, output.n);
      }

      const isChangeByVout = new Map<number, boolean>();
      for (let k = 0; unmatched.size > 0; k++) {
        const tweak = createTaggedHash('BIP0352/SharedSecret', Buffer.concat([sharedSecret, serialiseUint32(k)]));
        const outputKey = (spendPub: Uint8Array) => Buffer.from(ecc.pointAddScalar(spendPub, tweak, true)!.subarray(1)).toString('hex');
        const [mainKey, changeKey] = [outputKey(main.spendPub), outputKey(change.spendPub)];
        const matchedKey = unmatched.has(mainKey) ? mainKey : unmatched.has(changeKey) ? changeKey : undefined;
        if (matchedKey === undefined) break; // k only counts up past an output it found
        isChangeByVout.set(unmatched.get(matchedKey)!, matchedKey === changeKey);
        unmatched.delete(matchedKey);
      }
      return isChangeByVout;
    } catch (error) {
      console.warn('[SP] Could not work out which outputs are change:', error);
      return undefined;
    }
  }

  allowSend(): boolean {
    return true;
  }

  /**
   * Builds a transaction from whatever coin selection picks out of `utxos`: silent payment
   * coins, regular BIP-86 coins, or a mix of both, each input signed with its own key.
   */
  createTransaction(
    utxos: CreateTransactionUtxo[],
    targets: CreateTransactionTarget[],
    feeRate: number,
    changeAddress: string,
    sequence: number = AbstractHDElectrumWallet.finalRBFSequence,
    skipSigning = false,
    masterFingerprint: number = 0,
  ): CreateTransactionResult {
    if (targets.length === 0) throw new Error('No destination provided');
    if (utxos.length === 0) throw new Error('No UTXOs provided');

    // Select over every candidate at once, and only then look at what got picked: splitting the
    // candidates by type first would refuse a mix that coin selection might never have used.
    const { inputs, outputs, fee } = this.coinselect(utxos, targets, feeRate);

    // coinselect returns JSON clones, which turn `tweak` into a plain object; match each input
    // back to the caller's own UTXO to tell silent payment inputs from regular ones.
    const utxoMap = new Map(utxos.map(u => [`${u.txid}:${u.vout}`, u]));
    const selected = inputs.map(input => {
      const utxo = utxoMap.get(`${input.txid}:${input.vout}`);
      if (!utxo) {
        throw new Error(`UTXO not found: ${input.txid}:${input.vout}`);
      }
      return { input, utxo };
    });

    this.ensurePendingInputsInitialized();

    // Reserve SP UTXOs to prevent double-spend attempts. Only SP ones: broadcastTx reads
    // anything reserved here as an SP input.
    const inputKeys = selected.filter(({ utxo }) => isSilentPaymentUtxo(utxo)).map(({ input }) => `${input.txid}:${input.vout}`);
    inputKeys.forEach(key => this._sp_pending_inputs.add(key));

    try {
      // Resolve each input's keys once. `resolveSpendKeys` derives which key owns an SP UTXO
      // from its own tweak/pubKey, and a regular UTXO's key is checked against its address, so
      // this doubles as the check that every stored UTXO is internally consistent before we
      // build anything.
      const resolvedInputs = selected.map(({ input, utxo }) => ({ input, utxo, ...this.resolveInputKeys(utxo) }));

      const masterFingerprintBuffer = masterFingerprint
        ? Buffer.from(masterFingerprint.toString(16).padStart(8, '0'), 'hex').reverse()
        : Buffer.alloc(4);

      const network = this.getNetworkConfig().bitcoinjs;
      const psbt = new bitcoin.Psbt({ network });

      resolvedInputs.forEach(({ input, utxo, tapInternalKey }) => {
        if (!isSilentPaymentUtxo(utxo)) {
          this._addPsbtInput(psbt, input, sequence, masterFingerprintBuffer);
          return;
        }

        // taproot key-path input whose output key is the tweaked spend key itself
        psbt.addInput({
          hash: input.txid,
          index: input.vout,
          sequence,
          witnessUtxo: {
            script: Buffer.concat([
              Buffer.from([0x51, 0x20]), // OP_1 + PUSH32 (Taproot script)
              Buffer.from(utxo.pubKey, 'hex'),
            ]),
            value: BigInt(input.value),
          },
          tapInternalKey,
        });
      });

      // coinselect appends its change output as a bare `{ value }`
      let finalOutputs = outputs.map(o => (isChangeOutput(o) ? { ...o, address: changeAddress } : o));

      // BIP-352 derives a silent payment output (a recipient, or our own label-0 change) from the
      // sum of the input keys and the smallest outpoint, both taken over every input, so it has
      // to see the whole input set, SP and regular alike. Every input is a taproot key-path
      // spend, so all keys go in x-only and `calculateSumOfPrivateKeys` negates the ones whose
      // pubkey has an odd Y.
      const hasSilentPaymentOutput = finalOutputs.some(o => isSilentPaymentAddress(o.address, network));
      if (hasSilentPaymentOutput) {
        const inputPrivateKeys: PrivateKey[] = resolvedInputs.map(({ keyPair }) => ({
          key: Buffer.from(keyPair.privateKey!).toString('hex'),
          isXOnly: true,
        }));

        finalOutputs = resolveSilentPaymentTargets(
          finalOutputs,
          resolvedInputs.map(({ input }) => ({ txid: input.txid, vout: input.vout })),
          inputPrivateKeys,
          network,
        );
      }

      finalOutputs.forEach(output => {
        if (output.value === undefined || output.value === null) {
          throw new Error(`Transaction output to ${output.address} is missing a value`);
        }
        if (output.address) {
          psbt.addOutput({ address: output.address, value: BigInt(output.value) });
        } else if (output.script?.hex) {
          // a custom script, like OP_RETURN
          psbt.addOutput({ script: Buffer.from(output.script.hex, 'hex'), value: BigInt(output.value) });
        } else {
          throw new Error('Transaction output is missing an address');
        }
      });

      let tx: bitcoin.Transaction | undefined;

      if (!skipSigning) {
        // sign each input with the key of its own output, then round-trip verify the signature
        // we just produced (both sides trust witnessUtxo, so this catches a bad signature,
        // not a bad prevout); must run before finalizeAllInputs(), which strips tapKeySig
        resolvedInputs.forEach(({ input, keyPair }, idx) => {
          psbt.signTaprootInput(idx, keyPair);
          if (!psbt.validateSignaturesOfInput(idx, verifySchnorrSig)) {
            throw new Error(`UTXO ${input.txid}:${input.vout}: Schnorr signature verification failed`);
          }
        });

        psbt.finalizeAllInputs();
        tx = psbt.extractTransaction();
      }

      return {
        tx,
        psbt,
        inputs: inputs.map(i => ({
          txid: i.txid,
          vout: i.vout,
          address: i.address,
          value: i.value,
        })),
        // the outputs as built, so an sp1 recipient shows up as the output derived for it,
        // except change, which keeps the address the caller passed so it can recognize it
        outputs: finalOutputs.map((o, idx) => (isChangeOutput(outputs[idx]) ? { ...o, address: changeAddress } : o)),
        fee,
      };
    } catch (error) {
      // If transaction creation fails, release the reserved UTXOs
      inputKeys.forEach(key => this._sp_pending_inputs.delete(key));
      throw error;
    }
  }

  /** Our UTXOs by `txid:vout`: regular ones, and SP ones spent or not. */
  private getOwnUtxosByOutpoint(): Map<string, Utxo> {
    return new Map([...this.getRegularUtxos(), ...this.getSilentPaymentUTXOs()].map(u => [`${u.txid}:${u.vout}`, u]));
  }

  /**
   * What BIP-352 derives from a transaction's inputs, for a transaction whose every input is ours:
   * the summed input public key `A_sum`, the input hash over it and the smallest outpoint, and the
   * scan tweak `inputHash · A_sum` — the same 33-byte compressed point the indexer calls `scanTweak`,
   * which the scanner takes in place of the inputs.
   *
   * Every input must be ours, SP or regular: the input hash covers *all* of them, so a foreign
   * input would silently produce a wrong tweak that matches nothing. Returns null then. Spent SP
   * coins are still found, so this works after the transaction has been broadcast.
   */
  private computeInputScanData(
    tx: bitcoin.Transaction,
  ): { sumOfInputPubKeys: Uint8Array; inputHash: Uint8Array; tweak: Uint8Array } | null {
    const ourInputs = tx.ins.map(input => ({
      txid: Buffer.from(input.hash).reverse().toString('hex'),
      vout: input.index,
    }));

    const ownUtxos = this.getOwnUtxosByOutpoint();
    const inputPrivKeys: PrivateKey[] = [];
    for (const { txid, vout } of ourInputs) {
      const utxo = ownUtxos.get(`${txid}:${vout}`);
      if (!utxo) {
        console.warn(`[SP] Skipping scan data: input ${txid}:${vout} is not one of our UTXOs`);
        return null;
      }
      const { keyPair } = this.resolveInputKeys(utxo);
      inputPrivKeys.push({ key: Buffer.from(keyPair.privateKey!).toString('hex'), isXOnly: true });
    }
    if (inputPrivKeys.length === 0) return null;

    const sumOfInputPrivKeys = calculateSumOfPrivateKeys(inputPrivKeys);
    const sumOfInputPubKeys = ecc.pointFromScalar(sumOfInputPrivKeys, true);
    if (!sumOfInputPubKeys) {
      console.warn('[SP] Skipping scan data: summed input keys are not a valid point');
      return null;
    }

    // BIP-352 keys the input hash on the lexicographically smallest outpoint.
    const inputHash = createInputHash(sumOfInputPubKeys, findSmallestOutpoint(ourInputs));
    const tweak = ecc.pointMultiply(sumOfInputPubKeys, inputHash, true);
    if (!tweak) {
      console.warn('[SP] Skipping scan data: input hash is not a valid scalar');
      return null;
    }
    return { sumOfInputPubKeys, inputHash, tweak };
  }

  /**
   * The BIP-352 scan tweak (66 hex chars) of a transaction we are about to send or just sent, or
   * null when an input is not ours. Sent to the payee so they can find the payment in the mempool
   * without waiting for an indexer. It reveals nothing a block explorer's inputs would not, but it
   * does let the holder of the scan key find the outputs, so it only ever goes inside the encrypted chat.
   */
  computeScanTweak(tx: bitcoin.Transaction): string | null {
    const data = this.computeInputScanData(tx);
    return data ? Buffer.from(data.tweak).toString('hex') : null;
  }

  /**
   * Scan a transaction we just built for silent payment outputs belonging to us — in
   * practice our label-0 change, but a self-payment to the main address is found too.
   *
   * Every input must be ours, SP or regular: the BIP-352 input hash is computed over *all* of
   * them, so a foreign input would silently produce a wrong tweak that matches nothing.
   *
   * Note the tweak stored here already carries the label offset for a change match (that is
   * what the label map buys us), so change found this way is spendable with the *main*
   * spend key, whereas the Rust scanner reports the raw tweak against the labeled key.
   * Both are handled because `resolveSpendKeys` derives the owning key per UTXO.
   */
  private scanBroadcastedTxForOurOutputs(tx: bitcoin.Transaction, broadcastedTxid: string): void {
    const scanData = this.computeInputScanData(tx);
    if (!scanData) return;
    const { sumOfInputPubKeys, inputHash } = scanData;

    // Taproot outputs as the 33-byte even-Y pubkeys the scanner compares against.
    const outputsByHex = new Map<string, number>();
    tx.outs.forEach((out, idx) => {
      if (out.script.length === 34 && out.script[0] === 0x51 && out.script[1] === 0x20) {
        const compressed = Buffer.concat([Buffer.from([0x02]), Buffer.from(out.script.subarray(2))]);
        outputsByHex.set(compressed.toString('hex'), idx);
      }
    });
    if (outputsByHex.size === 0) return;

    const seed = this.getSeed();
    const networkConfig = this.getNetworkConfig();
    const matches = scanOutputs(
      getScanPrivateKey(seed, networkConfig),
      getSpendPublicKey(seed, networkConfig),
      sumOfInputPubKeys,
      inputHash,
      [...outputsByHex.keys()].map(hex => Buffer.from(hex, 'hex')),
      getSilentPaymentChangeLabelMap(seed, networkConfig),
    );

    const blockTime = Math.floor(Date.now() / 1000);
    for (const [outputHex, tweak] of matches) {
      const vout = outputsByHex.get(outputHex);
      if (vout === undefined) continue;

      const pubKey = outputHex.slice(2); // drop the 0x02 prefix back to x-only
      this.addUTXO({
        txid: broadcastedTxid,
        vout,
        value: Number(tx.outs[vout].value),
        height: 0,
        address: bitcoin.payments.p2tr({ pubkey: Buffer.from(pubKey, 'hex'), network: networkConfig.bitcoinjs }).address!,
        silentPaymentAddress: this.getSilentPaymentAddress()!,
        pubKey,
        tweak,
        blockHash: '',
        isSpent: false,
        blockTime,
      });
    }
  }

  /**
   * Override broadcastTx to mark SP UTXOs as spent only after successful broadcast, and to
   * record the transactions Electrum's history can't fully see: ones spending SP coins or
   * paying one of our silent payment outputs.
   */
  async broadcastTx(hex: string): Promise<boolean> {
    try {
      this.ensurePendingInputsInitialized();

      const tx = bitcoin.Transaction.fromHex(hex);

      // Each input with our UTXO behind it, if any, at its own index in `tx.ins`. An input is
      // SP if it's reserved as one or is one of our SP UTXOs.
      const ownUtxos = this.getOwnUtxosByOutpoint();
      const inputs = tx.ins.map((input, index) => {
        const txid = Buffer.from(input.hash).reverse().toString('hex');
        const vout = input.index;
        const inputKey = `${txid}:${vout}`;
        const utxo = ownUtxos.get(inputKey);
        const isSp = this._sp_pending_inputs.has(inputKey) || (utxo !== undefined && isSilentPaymentUtxo(utxo));
        return { txid, vout, index, utxo, isSp };
      });
      const spInputs = inputs.filter(input => input.isSp);

      // broadcast using parent implementation
      const txid = await super.broadcastTx(hex);

      if (txid) {
        const broadcastedTxid = tx.getId();

        // -------------------------
        // INSTANT SP CHANGE SCAN
        // -------------------------
        // Our change is a silent payment output whenever SP coins were on offer, so
        // `weOwnAddress` can't see it and it would stay invisible until the next indexer scan.
        // Rebuild the scan data from the inputs we just signed and scan this transaction
        // locally. That takes every input's key, so only when all of them are ours.
        if (inputs.every(input => input.utxo)) {
          try {
            this.scanBroadcastedTxForOurOutputs(tx, broadcastedTxid);
          } catch (scanError) {
            console.warn('[SP] Post-broadcast instant scan failed:', scanError);
          }
        }

        const hasSpOutputOfOurs = this.getSilentPaymentUTXOs().some(u => u.txid === broadcastedTxid);
        if (spInputs.length === 0 && !hasSpOutputOfOurs) {
          // nothing SP about it: Electrum history covers it in full
          return txid;
        }

        // start with 0, subtract our inputs (SP and regular alike), add our outputs (change)
        let value = 0;

        for (const { txid: inputTxid, vout, utxo, isSp } of inputs) {
          if (utxo) {
            value -= utxo.value;
          } else if (isSp) {
            console.warn(`[SP] UTXO not found for input ${inputTxid}:${vout}, value calculation may be incorrect`);
          }
        }

        // add back any outputs going to our addresses (change)
        for (let idx = 0; idx < tx.outs.length; idx++) {
          const output = tx.outs[idx];

          // Any SP output of this tx that our scan claimed is ours — change *or* a
          // self-payment to the main address, both of which `weOwnAddress` cannot see.
          const isSpOutputOfOurs = this._utxo.some(u => u.txid === broadcastedTxid && u.vout === idx && 'tweak' in u);
          if (isSpOutputOfOurs) {
            value += Number(output.value);
            continue;
          }

          try {
            const address = bitcoin.address.fromOutputScript(output.script, this.getNetworkConfig().bitcoinjs);
            if (this.weOwnAddress(address)) {
              value += Number(output.value);
            }
          } catch (e) {
            // If we can't decode the address, assume it's not ours
            console.warn('[SP] Failed to decode output address for value calculation:', e);
          }
        }

        const spendingTx: Transaction = {
          txid: broadcastedTxid,
          hash: broadcastedTxid,
          version: tx.version,
          size: tx.byteLength(),
          vsize: tx.virtualSize(),
          weight: tx.weight(),
          locktime: tx.locktime,
          value,
          confirmations: 0,
          blockhash: '',
          time: Math.floor(Date.now() / 1000),
          blocktime: Math.floor(Date.now() / 1000),
          timestamp: Math.floor(Date.now() / 1000),
          inputs: inputs
            .filter(input => input.utxo || input.isSp)
            .map(({ txid: inputTxid, vout, index, utxo, isSp }) => ({
              txid: inputTxid,
              vout,
              scriptSig: { asm: '', hex: '' },
              txinwitness: [],
              sequence: tx.ins[index].sequence,
              addresses: [(isSp ? this.getSilentPaymentAddress() : utxo?.address) || ''],
              value: utxo?.value || 0,
            })),
          outputs: tx.outs.map((output, n) => {
            // Decode the address from the output script
            let addresses: string[] = [];
            try {
              const address = bitcoin.address.fromOutputScript(output.script, this.getNetworkConfig().bitcoinjs);
              addresses = [address];
            } catch (e) {
              // If address decoding fails, leave empty
              console.warn('[SP] Failed to decode output address:', e);
            }

            return {
              value: Number(output.value),
              n,
              scriptPubKey: {
                asm: '',
                hex: Buffer.from(output.script).toString('hex'),
                reqSigs: 1,
                type:
                  output.script[0] === 0x00 && output.script[1] === 0x14
                    ? 'witness_v0_keyhash'
                    : output.script[0] === 0x51 && output.script[1] === 0x20
                      ? 'witness_v1_taproot'
                      : 'unknown',
                addresses,
              },
            };
          }),
        };

        // a rebroadcast of the same transaction must not list it twice
        if (!this._sp_spending_txs.some(t => t.txid === broadcastedTxid)) {
          this._sp_spending_txs.push(spendingTx);
        }

        for (const { txid: inputTxid, vout } of spInputs) {
          const inputKey = `${inputTxid}:${vout}`;
          this._sp_pending_inputs.delete(inputKey);
          this.markUTXOAsSpent(inputTxid, vout);
        }
        this.fetchUtxo().catch(error => console.warn('[SP] Post-broadcast fetchUtxo failed:', error));

        this.onPersistCallback?.();
        this.onBalanceChangeCallback?.();
      }

      return txid;
    } catch (error) {
      this.releaseUTXOsFromTx(hex);
      throw error;
    }
  }

  clearCache(): void {
    if (this.transactionProcessor) {
      this.transactionProcessor.clear();
      this.transactionProcessor = null;
    }

    if (this.cachedSeed) {
      this.cachedSeed.fill(0);
      this.cachedSeed = null;
    }

    if (this.spendKeyCandidates) {
      this.spendKeyCandidates.forEach(({ spendPriv }) => spendPriv.fill(0));
      this.spendKeyCandidates = null;
    }

    this.stopPolling();
    this.invalidateUTXOCache();
    this.spChangeByOutpoint.clear();
    this._sp_pending_inputs = new Set();
    this.onBalanceChangeCallback = null;
    this.onPersistCallback = null;
    this._onScanStateChangeCallback = null;
    this._scanState = IDLE_SCAN_STATE;
    this._clearPause();
    this._scanSamples = [];
  }
}
