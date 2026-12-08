import React from 'react';
import { act, renderHook } from '@testing-library/react-native';

import { ShroudApp } from '../../class';
import { HDSilentPaymentsWallet } from '../../class/wallets/hd-bip352-wallet';
import { StorageProvider } from '../../components/Context/StorageProvider';
import { useStorage } from '../../hooks/context/useStorage';
import { setActiveNetwork } from '../../modules/network';
import { isUrgentBackupPromptSnoozed, resetUrgentBackupPromptSnooze, snoozeUrgentBackupPrompt } from '../../helpers/backupReminder';

const MNEMONIC_A = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const MNEMONIC_B = 'legal winner thank year wave sausage worth useful legal winner thank yellow';

const wrapper = ({ children }: { children: React.ReactNode }) => <StorageProvider>{children}</StorageProvider>;

describe('unit - StorageProvider.markWalletBackedUp', () => {
  const app = ShroudApp.getInstance();
  let saveSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    resetUrgentBackupPromptSnooze();
    setActiveNetwork('bitcoin');
    app.wallets = [];
    saveSpy = jest.spyOn(app, 'saveToDisk').mockResolvedValue(undefined);
  });

  afterEach(() => {
    app.wallets = [];
    setActiveNetwork('bitcoin');
    jest.restoreAllMocks();
  });

  it('marks the target wallet and every other-chain wallet sharing its phrase, and clears their snooze', async () => {
    setActiveNetwork('bitcoin');
    const mainnet = HDSilentPaymentsWallet.fromMnemonic(MNEMONIC_A);
    setActiveNetwork('signet');
    const signetSame = HDSilentPaymentsWallet.fromMnemonic(MNEMONIC_A);
    const signetDifferent = HDSilentPaymentsWallet.fromMnemonic(MNEMONIC_B);
    setActiveNetwork('bitcoin');

    app.wallets = [mainnet, signetSame, signetDifferent];
    snoozeUrgentBackupPrompt(mainnet.getID());
    snoozeUrgentBackupPrompt(signetSame.getID());
    snoozeUrgentBackupPrompt(signetDifferent.getID());

    const { result } = renderHook(() => useStorage(), { wrapper });

    await act(async () => {
      await result.current.markWalletBackedUp(mainnet.getID());
    });

    expect(mainnet.getUserHasSavedExport()).toBe(true);
    expect(signetSame.getUserHasSavedExport()).toBe(true);
    expect(signetDifferent.getUserHasSavedExport()).toBe(false);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(saveSpy).toHaveBeenCalledWith({ throwOnError: true });
    expect(isUrgentBackupPromptSnoozed(mainnet.getID())).toBe(false);
    expect(isUrgentBackupPromptSnoozed(signetSame.getID())).toBe(false);
    expect(isUrgentBackupPromptSnoozed(signetDifferent.getID())).toBe(true);
  });

  it('rolls back userHasSavedExport when ShroudApp.saveToDisk hits a storage write error', async () => {
    saveSpy.mockRestore();
    const realmSpy = jest.spyOn(app, 'getRealmForTransactions').mockResolvedValue(undefined as any);
    const setItemSpy = jest.spyOn(app, 'setItem').mockRejectedValueOnce(new Error('keychain write failed'));
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const mainnet = HDSilentPaymentsWallet.fromMnemonic(MNEMONIC_A);
    app.wallets = [mainnet];
    snoozeUrgentBackupPrompt(mainnet.getID());

    const { result } = renderHook(() => useStorage(), { wrapper });

    await act(async () => {
      await expect(result.current.markWalletBackedUp(mainnet.getID())).rejects.toThrow('keychain write failed');
    });

    expect(mainnet.getUserHasSavedExport()).toBe(false);
    expect(isUrgentBackupPromptSnoozed(mainnet.getID())).toBe(true);
    realmSpy.mockRestore();
    setItemSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });
});
