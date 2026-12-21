import assert from 'assert';
import React from 'react';
import { act, renderHook } from '@testing-library/react-native';

import { ShroudApp } from '../../class';
import { HDSilentPaymentsWallet } from '../../class/wallets/hd-bip352-wallet';
import { StorageProvider } from '../../components/Context/StorageProvider';
import { useStorage } from '../../hooks/context/useStorage';
import { IDLE_SCAN_STATE } from '../../helpers/silent-payments';

const shroudApp = ShroudApp.getInstance();

const lastArg = (spy: jest.SpyInstance) => spy.mock.calls[spy.mock.calls.length - 1][0];

describe('StorageProvider createFakeStorage', () => {
  let wallet: HDSilentPaymentsWallet;
  let cancelScanAndWait: jest.SpyInstance;
  let setOnScanStateChangeCallback: jest.SpyInstance;
  let setOnPersistCallback: jest.SpyInstance;
  let setOnBalanceChangeCallback: jest.SpyInstance;

  beforeEach(() => {
    wallet = new HDSilentPaymentsWallet();
    wallet.setSecret('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
    cancelScanAndWait = jest.spyOn(wallet, 'cancelScanAndWait');
    setOnScanStateChangeCallback = jest.spyOn(wallet, 'setOnScanStateChangeCallback');
    setOnPersistCallback = jest.spyOn(wallet, 'setOnPersistCallback');
    setOnBalanceChangeCallback = jest.spyOn(wallet, 'setOnBalanceChangeCallback');
    shroudApp.wallets = [wallet];
    shroudApp.tx_metadata = { abc: { memo: 'real' } };
  });

  afterEach(() => jest.restoreAllMocks());

  // A loaded session whose wallet is mid-scan.
  const renderScanning = async () => {
    const hook = renderHook(() => useStorage(), { wrapper: ({ children }) => <StorageProvider>{children}</StorageProvider> });
    await act(async () => hook.result.current.setWalletsInitialized(true));
    await act(async () => lastArg(setOnScanStateChangeCallback)({ ...IDLE_SCAN_STATE, status: 'scanning' }));
    assert.strictEqual(hook.result.current.scanState.status, 'scanning');
    return hook;
  };

  it('stops the outgoing wallet and drops its memos before switching to the decoy', async () => {
    jest.spyOn(shroudApp, 'createFakeStorage').mockImplementation(async () => {
      shroudApp.wallets = [];
      shroudApp.tx_metadata = {};
      return true;
    });
    const { result } = await renderScanning();

    let created;
    await act(async () => {
      created = await result.current.createFakeStorage('duress-password');
    });

    assert.strictEqual(created, true);
    expect(cancelScanAndWait).toHaveBeenCalled();
    assert.strictEqual(lastArg(setOnScanStateChangeCallback), null);
    assert.strictEqual(lastArg(setOnPersistCallback), null);
    assert.strictEqual(lastArg(setOnBalanceChangeCallback), null);
    assert.deepStrictEqual(result.current.scanState, IDLE_SCAN_STATE);
    assert.deepStrictEqual(result.current.txMetadata, {});
    assert.deepStrictEqual(result.current.wallets, []);
  });

  it('hands the callbacks back when the decoy cannot be written', async () => {
    jest.spyOn(shroudApp, 'createFakeStorage').mockRejectedValue(new Error('keystore unavailable'));
    const { result } = await renderScanning();

    await act(async () => {
      await expect(result.current.createFakeStorage('duress-password')).rejects.toThrow('keystore unavailable');
    });

    assert.strictEqual(typeof lastArg(setOnScanStateChangeCallback), 'function');
    assert.strictEqual(typeof lastArg(setOnPersistCallback), 'function');
    assert.strictEqual(typeof lastArg(setOnBalanceChangeCallback), 'function');
    assert.deepStrictEqual(result.current.txMetadata, { abc: { memo: 'real' } });
    assert.deepStrictEqual(result.current.wallets, [wallet]);
  });
});
