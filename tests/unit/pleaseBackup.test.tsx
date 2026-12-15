import React from 'react';
import { AppState, AppStateStatus, InteractionManager } from 'react-native';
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
jest.mock('../../helpers/windowRect', () => ({
  ...jest.requireActual('../../helpers/windowRect'),
  measureRectInWindow: (_ref: unknown, onMeasured: (rect: { top: number; left: number; width: number; height: number }) => void) =>
    onMeasured({ left: 0, top: 0, width: 300, height: 200 }),
}));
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

  const revealAndProceedToVerify = (screen: ReturnType<typeof renderScreen>) => {
    fireEvent.press(screen.getByTestId('ViewRecoveryPhrase'));
    fireEvent.scroll(screen.getByTestId('PleaseBackupScrollView'), {
      nativeEvent: { contentOffset: { y: 0 }, contentSize: { width: 300, height: 600 }, layoutMeasurement: { width: 300, height: 600 } },
    });
    fireEvent.press(screen.getByTestId('RevealSeedPhrase'));
    fireEvent.press(screen.getByTestId('ConfirmWrittenDown'));
    fireEvent.press(screen.getByTestId('ContinueToVerify'));
  };

  it('blocks advancing to verification before the seed phrase is revealed', () => {
    const screen = renderScreen();

    fireEvent.press(screen.getByTestId('ViewRecoveryPhrase'));
    fireEvent.press(screen.getByTestId('ConfirmWrittenDown'));
    fireEvent.press(screen.getByTestId('ContinueToVerify'));

    expect(runProtected).not.toHaveBeenCalled();
    expect(screen.queryByTestId('MockCompleteVerify')).toBeNull();
  });

  it('marks the wallet backed up and returns once verification succeeds', async () => {
    const screen = renderScreen();

    revealAndProceedToVerify(screen);

    await act(async () => {
      fireEvent.press(screen.getByTestId('MockCompleteVerify'));
    });

    await waitFor(() => expect(markWalletBackedUp).toHaveBeenCalledWith(WALLET_ID));
    expect(runProtected).toHaveBeenCalledTimes(1);
    expect(goBack).toHaveBeenCalledTimes(1);
  });

  it('alerts with a clear localized message and stays on screen when saving backup status fails', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    markWalletBackedUp.mockRejectedValue(new Error('raw keychain failure'));
    const screen = renderScreen();

    revealAndProceedToVerify(screen);

    await act(async () => {
      fireEvent.press(screen.getByTestId('MockCompleteVerify'));
    });

    await waitFor(() =>
      expect(mockPresentAlert).toHaveBeenCalledWith({
        title: loc.errors.error,
        message: loc.pleasebackup.save_failed,
      }),
    );
    expect(goBack).not.toHaveBeenCalled();
    expect(navigateToWalletsList).not.toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });

  it('hides verification and requires re-reveal when the app leaves active state', () => {
    let onAppStateChange: ((state: AppStateStatus) => void) | undefined;
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
      onAppStateChange = listener as (state: AppStateStatus) => void;
      return { remove: jest.fn() } as any;
    });

    const screen = renderScreen();
    revealAndProceedToVerify(screen);
    expect(screen.getByTestId('MockCompleteVerify')).toBeTruthy();

    act(() => {
      onAppStateChange?.('inactive');
    });

    expect(screen.queryByTestId('MockCompleteVerify')).toBeNull();
    // Checkbox and continue are locked again until re-authenticated.
    fireEvent.press(screen.getByTestId('ConfirmWrittenDown'));
    fireEvent.press(screen.getByTestId('ContinueToVerify'));
    expect(screen.queryByTestId('MockCompleteVerify')).toBeNull();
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
