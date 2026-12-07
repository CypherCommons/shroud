import React from 'react';
import { InteractionManager } from 'react-native';
import { NavigationContainer } from '@react-navigation/native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

import PleaseBackup from '../../screen/wallets/PleaseBackup';
import { ShroudDefaultTheme } from '../../components/themes';
import { useStorage } from '../../hooks/context/useStorage';
import { useSettings } from '../../hooks/context/useSettings';
import { useScreenProtect } from '../../hooks/useScreenProtect';
import { useExtendedNavigation } from '../../hooks/useExtendedNavigation';
import { useProtectedAction } from '../../hooks/useProtectedAction';
import presentAlert from '../../components/Alert';
import loc from '../../loc';

const mockUseRoute = jest.fn();

jest.mock('@react-navigation/native', () => ({
  ...jest.requireActual('@react-navigation/native'),
  useRoute: () => mockUseRoute(),
  useFocusEffect: jest.fn(),
}));
jest.mock('@react-native-community/blur', () => ({ BlurView: () => null }));
jest.mock('../../hooks/context/useStorage');
jest.mock('../../hooks/context/useSettings');
jest.mock('../../hooks/useScreenProtect', () => ({ useScreenProtect: jest.fn() }));
jest.mock('../../hooks/useExtendedNavigation');
jest.mock('../../hooks/useProtectedAction');
jest.mock('../../components/Alert');
jest.mock('../../components/PinPrompt', () => {
  const { Text } = require('react-native');
  return ({ subtitle }: { subtitle: string }) => <Text>{subtitle}</Text>;
});
jest.mock('../../components/SeedVerification', () => {
  const { TouchableOpacity, Text } = require('react-native');
  return ({ onSuccess }: { onSuccess: () => void }) => (
    <TouchableOpacity testID="MockCompleteVerify" onPress={onSuccess}>
      <Text>Complete</Text>
    </TouchableOpacity>
  );
});
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native');
  return {
    SafeAreaView: View,
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
  };
});

const mockUseStorage = useStorage as jest.Mock;
const mockUseSettings = useSettings as jest.Mock;
const mockUseScreenProtect = useScreenProtect as jest.Mock;
const mockUseExtendedNavigation = useExtendedNavigation as jest.Mock;
const mockUseProtectedAction = useProtectedAction as jest.Mock;
const mockPresentAlert = presentAlert as jest.Mock;

const WALLET_ID = 'wallet-1';
const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

const renderScreen = () =>
  render(
    <NavigationContainer theme={ShroudDefaultTheme}>
      <PleaseBackup />
    </NavigationContainer>,
  );

describe('unit - PleaseBackup', () => {
  let markWalletBackedUp: jest.Mock;
  let goBack: jest.Mock;
  let canGoBack: jest.Mock;
  let navigateToWalletsList: jest.Mock;
  let runProtected: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(InteractionManager, 'runAfterInteractions').mockImplementation((cb: any) => {
      if (typeof cb === 'function') cb();
      return { then: jest.fn(), done: jest.fn(), cancel: jest.fn() } as any;
    });

    markWalletBackedUp = jest.fn().mockResolvedValue(undefined);
    goBack = jest.fn();
    canGoBack = jest.fn().mockReturnValue(true);
    navigateToWalletsList = jest.fn();
    runProtected = jest.fn((onGranted: () => void) => onGranted());

    mockUseRoute.mockReturnValue({ params: { walletID: WALLET_ID } });
    mockUseStorage.mockReturnValue({
      wallets: [{ getID: () => WALLET_ID, getSecret: () => MNEMONIC }],
      markWalletBackedUp,
    });
    mockUseSettings.mockReturnValue({ isScreenCaptureAllowed: false });
    mockUseScreenProtect.mockReturnValue({ enableScreenProtect: jest.fn(), disableScreenProtect: jest.fn() });
    mockUseExtendedNavigation.mockReturnValue({ goBack, canGoBack, navigateToWalletsList });
    mockUseProtectedAction.mockReturnValue({
      runProtected,
      isAuthenticating: false,
      isPinPromptVisible: false,
      cancelPinPrompt: jest.fn(),
      onPinCorrect: jest.fn(),
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('goes straight back from the intro step without a blocking alert', () => {
    const screen = renderScreen();

    fireEvent.press(screen.getByTestId('BackupIntroBackButton'));

    expect(mockPresentAlert).not.toHaveBeenCalled();
    expect(goBack).toHaveBeenCalledTimes(1);
  });

  it('marks the wallet backed up and returns once verification succeeds', async () => {
    const screen = renderScreen();

    fireEvent.press(screen.getByTestId('ViewRecoveryPhrase'));
    fireEvent.press(screen.getByTestId('ConfirmWrittenDown'));
    fireEvent.press(screen.getByTestId('ContinueToVerify'));

    await act(async () => {
      fireEvent.press(screen.getByTestId('MockCompleteVerify'));
    });

    await waitFor(() => expect(markWalletBackedUp).toHaveBeenCalledWith(WALLET_ID));
    expect(goBack).toHaveBeenCalledTimes(1);
  });

  it('alerts and stays on screen when saving backup status fails', async () => {
    markWalletBackedUp.mockRejectedValue(new Error('save failed'));
    const screen = renderScreen();

    fireEvent.press(screen.getByTestId('ViewRecoveryPhrase'));
    fireEvent.press(screen.getByTestId('ConfirmWrittenDown'));
    fireEvent.press(screen.getByTestId('ContinueToVerify'));

    await act(async () => {
      fireEvent.press(screen.getByTestId('MockCompleteVerify'));
    });

    await waitFor(() =>
      expect(mockPresentAlert).toHaveBeenCalledWith({
        title: loc.errors.error,
        message: 'save failed',
      }),
    );
    expect(goBack).not.toHaveBeenCalled();
    expect(navigateToWalletsList).not.toHaveBeenCalled();
  });

  it('renders PinPrompt when seed reveal requires PIN authentication', () => {
    mockUseProtectedAction.mockReturnValue({
      runProtected,
      isAuthenticating: false,
      isPinPromptVisible: true,
      cancelPinPrompt: jest.fn(),
      onPinCorrect: jest.fn(),
    });

    const screen = renderScreen();
    expect(screen.getByText(loc.settings.security_recovery_phrase_pin_subtitle)).toBeTruthy();
  });
});
