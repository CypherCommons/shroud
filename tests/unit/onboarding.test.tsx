import React from 'react';
import { NavigationContainer } from '@react-navigation/native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

import OnboardingScreen from '../../screen/wallets/OnboardingScreen';
import { HDSilentPaymentsWallet } from '../../class/wallets/hd-bip352-wallet';
import { useStorage } from '../../hooks/context/useStorage';
import { useExtendedNavigation } from '../../hooks/useExtendedNavigation';
import { getDefaultIndexer } from '../../modules/SilentPaymentIndexer';
import { BIP352_ACTIVATION_HEIGHT } from '../../modules/constants';
import { setActiveNetwork } from '../../modules/network';
import presentAlert from '../../components/Alert';
import loc from '../../loc';

jest.mock('../../hooks/context/useStorage');
jest.mock('../../hooks/useExtendedNavigation');
jest.mock('../../modules/SilentPaymentIndexer');
jest.mock('../../components/Alert');
jest.mock('../../modules/hapticFeedback');
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native');
  return { SafeAreaView: View };
});

const mockUseStorage = useStorage as jest.Mock;
const mockUseExtendedNavigation = useExtendedNavigation as jest.Mock;
const mockGetDefaultIndexer = getDefaultIndexer as jest.Mock;
const mockPresentAlert = presentAlert as jest.Mock;

const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const TIP = 900000;

const signetWallet = (): HDSilentPaymentsWallet => {
  setActiveNetwork('signet');
  const wallet = HDSilentPaymentsWallet.fromMnemonic(MNEMONIC, 'extra words');
  wallet.setLabel('Everyday');
  wallet.setUserHasSavedExport(true);
  setActiveNetwork('bitcoin');
  return wallet;
};

const renderScreen = () =>
  render(
    <NavigationContainer>
      <OnboardingScreen />
    </NavigationContainer>,
  );

describe('unit - Onboarding', () => {
  let addWallet: jest.Mock;
  let deleteWallet: jest.Mock;
  let saveToDisk: jest.Mock;
  let switchNetwork: jest.Mock;
  let navigate: jest.Mock;
  let navigateToWalletsList: jest.Mock;
  let getLatestBlockHeight: jest.Mock;

  const mockStorage = (walletToReuse?: HDSilentPaymentsWallet) =>
    mockUseStorage.mockReturnValue({
      wallets: [],
      addWallet,
      deleteWallet,
      saveToDisk,
      activeNetworkId: 'bitcoin',
      isSwitchingNetwork: false,
      switchNetwork,
      scanState: { status: 'idle' },
      walletToReuse,
    });

  // Taps the reuse button and answers the dialog it opens.
  const reuseWith = async (answer: string) => {
    const screen = renderScreen();
    fireEvent.press(screen.getByText(loc.formatString(loc.onboarding.reuse_phrase, { from: 'Signet' })));
    const [{ title, message, buttons }] = mockPresentAlert.mock.calls[0];
    expect(title).toBe(loc.formatString(loc.onboarding.reuse_phrase_title, { from: 'Signet' }));
    expect(message).toBe(loc.formatString(loc.onboarding.reuse_phrase_message, { to: 'Mainnet' }));
    await act(async () => buttons.find((b: { text: string }) => b.text === answer).onPress());
  };

  const addedWallet = () => addWallet.mock.calls[0][0] as HDSilentPaymentsWallet;

  beforeEach(() => {
    jest.clearAllMocks();
    addWallet = jest.fn().mockReturnValue(true);
    deleteWallet = jest.fn();
    saveToDisk = jest.fn().mockResolvedValue(undefined);
    switchNetwork = jest.fn().mockResolvedValue(undefined);
    navigate = jest.fn();
    navigateToWalletsList = jest.fn();
    getLatestBlockHeight = jest.fn().mockResolvedValue({ height: TIP });
    mockUseExtendedNavigation.mockReturnValue({ navigate, navigateToWalletsList });
    mockGetDefaultIndexer.mockReturnValue({ getLatestBlockHeight });
  });

  afterEach(() => setActiveNetwork('bitcoin'));

  describe('network picker', () => {
    const openPicker = async () => {
      const screen = renderScreen();
      await act(async () => fireEvent.press(screen.getByTestId('OnboardingNetworkButton')));
      return screen;
    };

    it('lists the selectable chains with the active one checked', async () => {
      mockStorage();
      const screen = await openPicker();
      expect(screen.getByTestId('ToolTipMenuItem-bitcoin').props.accessibilityLabel).toBe('Mainnet');
      expect(screen.getByTestId('ToolTipMenuItem-bitcoin').props.accessibilityState).toMatchObject({ checked: true });
      expect(screen.getByTestId('ToolTipMenuItem-signet').props.accessibilityLabel).toBe('Signet');
      expect(screen.getByTestId('ToolTipMenuItem-signet').props.accessibilityState).toMatchObject({ checked: false });
    });

    it('switches to the chain picked from it', async () => {
      mockStorage();
      const screen = await openPicker();
      fireEvent.press(screen.getByTestId('ToolTipMenuItem-signet'));
      await waitFor(() => expect(switchNetwork).toHaveBeenCalledWith('signet'));
    });
  });

  describe('reusing a recovery phrase from another chain', () => {
    it('is not offered when no other chain has a wallet', () => {
      mockStorage(undefined);
      const screen = renderScreen();
      expect(screen.queryByTestId('ReuseRecoveryPhrase')).toBeNull();
    });

    it('sets up this chain from the same phrase and passphrase, scanning from now', async () => {
      const source = signetWallet();
      mockStorage(source);

      await reuseWith(loc.onboarding.reuse_phrase_start_now);
      await waitFor(() => expect(navigateToWalletsList).toHaveBeenCalled());

      const wallet = addedWallet();
      expect(wallet.networkId).toBe('bitcoin');
      expect(wallet.getSecret()).toBe(source.getSecret());
      expect(wallet.getPassphrase()).toBe('extra words');
      expect(wallet.getID()).not.toBe(source.getID());
      expect(wallet.getLabel()).toBe('Everyday');
      expect(wallet.getUserHasSavedExport()).toBe(true);
      expect(wallet.getEffectiveBirthHeight()).toBe(TIP);
      expect(saveToDisk).toHaveBeenCalled();
    });

    it('scans the whole chain when the phrase may have been paid there before', async () => {
      mockStorage(signetWallet());

      await reuseWith(loc.onboarding.reuse_phrase_scan_history);
      await waitFor(() => expect(navigateToWalletsList).toHaveBeenCalled());

      expect(addedWallet().getEffectiveBirthHeight()).toBe(BIP352_ACTIVATION_HEIGHT);
      expect(getLatestBlockHeight).not.toHaveBeenCalled();
    });

    it('stops at the single-wallet limit without saving', async () => {
      addWallet.mockReturnValue(false);
      mockStorage(signetWallet());

      await reuseWith(loc.onboarding.reuse_phrase_start_now);

      expect(mockPresentAlert).toHaveBeenLastCalledWith({ message: loc.wallets.single_wallet_limit });
      expect(saveToDisk).not.toHaveBeenCalled();
      expect(navigateToWalletsList).not.toHaveBeenCalled();
    });

    it('takes the wallet back out when it cannot be saved', async () => {
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      saveToDisk.mockRejectedValue(new Error('disk full'));
      mockStorage(signetWallet());

      await reuseWith(loc.onboarding.reuse_phrase_start_now);

      expect(deleteWallet).toHaveBeenCalledWith(addedWallet());
      expect(mockPresentAlert).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: loc.errors.error, message: loc.onboarding.create_wallet_failed }),
      );
      expect(navigateToWalletsList).not.toHaveBeenCalled();
      consoleErrorSpy.mockRestore();
    });

    it('shows a clear error message if deriving the reused wallet fails', async () => {
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      mockStorage(signetWallet());
      const fromMnemonicSpy = jest.spyOn(HDSilentPaymentsWallet, 'fromMnemonic').mockImplementationOnce(() => {
        throw new Error('derivation error');
      });

      await reuseWith(loc.onboarding.reuse_phrase_start_now);

      expect(mockPresentAlert).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: loc.errors.error, message: loc.onboarding.create_wallet_failed }),
      );
      expect(navigateToWalletsList).not.toHaveBeenCalled();
      fromMnemonicSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    });
  });

  describe('one-tap wallet creation', () => {
    it('creates an unbacked-up wallet and goes straight to the home screen', async () => {
      mockStorage(undefined);
      const screen = renderScreen();

      await act(async () => fireEvent.press(screen.getByTestId('CreateWallet')));
      await waitFor(() => expect(navigateToWalletsList).toHaveBeenCalledTimes(1));

      const wallet = addedWallet();
      expect(wallet.getUserHasSavedExport()).toBe(false);
      expect(wallet.getEffectiveBirthHeight()).toBe(TIP);
      expect(saveToDisk).toHaveBeenCalledTimes(1);
      expect(saveToDisk).toHaveBeenCalledWith(false, { throwOnError: true });
      expect(navigate).not.toHaveBeenCalled();
    });

    it('disables the network switcher while wallet creation is in flight', async () => {
      let resolveHeight!: (value: { height: number }) => void;
      getLatestBlockHeight.mockReturnValue(
        new Promise<{ height: number }>(resolve => {
          resolveHeight = resolve;
        }),
      );
      mockStorage(undefined);
      const screen = renderScreen();

      await act(async () => {
        fireEvent.press(screen.getByTestId('CreateWallet'));
      });

      expect(screen.getByTestId('OnboardingNetworkButton').props.accessibilityState).toMatchObject({ disabled: true });
      await act(async () => {
        fireEvent.press(screen.getByTestId('OnboardingNetworkButton'));
      });
      expect(screen.queryByTestId('ToolTipMenuItem-signet')).toBeNull();
      expect(switchNetwork).not.toHaveBeenCalled();

      await act(async () => resolveHeight({ height: TIP }));
      await waitFor(() => expect(navigateToWalletsList).toHaveBeenCalledTimes(1));
    });

    it('rolls back and does not navigate if the active network changes mid-creation', async () => {
      let resolveHeight!: (value: { height: number }) => void;
      getLatestBlockHeight.mockReturnValue(
        new Promise<{ height: number }>(resolve => {
          resolveHeight = resolve;
        }),
      );
      mockStorage(undefined);
      const screen = renderScreen();

      await act(async () => {
        fireEvent.press(screen.getByTestId('CreateWallet'));
      });

      setActiveNetwork('signet');
      await act(async () => resolveHeight({ height: TIP }));

      expect(deleteWallet).toHaveBeenCalledWith(addedWallet());
      expect(saveToDisk).not.toHaveBeenCalled();
      expect(navigateToWalletsList).not.toHaveBeenCalled();
    });

    it('shows a clear error message when wallet generation fails and allows retry', async () => {
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const generateSpy = jest.spyOn(HDSilentPaymentsWallet.prototype, 'generate').mockRejectedValueOnce(new Error('rng unavailable'));
      mockStorage(undefined);
      const screen = renderScreen();

      await act(async () => fireEvent.press(screen.getByTestId('CreateWallet')));

      expect(mockPresentAlert).toHaveBeenCalledWith(
        expect.objectContaining({ title: loc.errors.error, message: loc.onboarding.create_wallet_failed }),
      );
      expect(addWallet).not.toHaveBeenCalled();
      expect(navigateToWalletsList).not.toHaveBeenCalled();

      // Retry succeeds once the failure clears.
      await act(async () => fireEvent.press(screen.getByTestId('CreateWallet')));
      await waitFor(() => expect(navigateToWalletsList).toHaveBeenCalledTimes(1));

      generateSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    });

    it('shows a clear error message when saving fails during one-tap creation and allows retry', async () => {
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      saveToDisk.mockRejectedValueOnce(new Error('keychain locked'));
      mockStorage(undefined);
      const screen = renderScreen();

      await act(async () => fireEvent.press(screen.getByTestId('CreateWallet')));

      expect(deleteWallet).toHaveBeenCalledWith(addedWallet());
      expect(mockPresentAlert).toHaveBeenCalledWith(
        expect.objectContaining({ title: loc.errors.error, message: loc.onboarding.create_wallet_failed }),
      );
      expect(navigateToWalletsList).not.toHaveBeenCalled();

      // Retry succeeds.
      await act(async () => fireEvent.press(screen.getByTestId('CreateWallet')));
      await waitFor(() => expect(navigateToWalletsList).toHaveBeenCalledTimes(1));

      consoleErrorSpy.mockRestore();
    });

    it('ignores rapid double-taps while wallet creation is in flight', async () => {
      let resolveHeight!: (value: { height: number }) => void;
      getLatestBlockHeight.mockReturnValue(
        new Promise<{ height: number }>(resolve => {
          resolveHeight = resolve;
        }),
      );
      mockStorage(undefined);
      const screen = renderScreen();

      await act(async () => {
        fireEvent.press(screen.getByTestId('CreateWallet'));
        fireEvent.press(screen.getByTestId('CreateWallet'));
      });

      await act(async () => resolveHeight({ height: TIP }));
      await waitFor(() => expect(navigateToWalletsList).toHaveBeenCalledTimes(1));

      expect(addWallet).toHaveBeenCalledTimes(1);
      expect(mockPresentAlert).not.toHaveBeenCalled();
    });
  });
});
