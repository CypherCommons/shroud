import React from 'react';
import { NavigationContainer } from '@react-navigation/native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

import WalletsList from '../../screen/wallets/WalletsList';
import { ShroudDefaultTheme } from '../../components/themes';
import { BACKUP_URGENT_THRESHOLD_SATS, resetUrgentBackupPromptSnooze } from '../../helpers/backupReminder';
import { BitcoinUnit } from '../../models/bitcoinUnits';
import { useStorage } from '../../hooks/context/useStorage';
import { useSettings } from '../../hooks/context/useSettings';
import { useExtendedNavigation } from '../../hooks/useExtendedNavigation';
import { useContacts } from '../../hooks/context/useContacts';
import { useSendToAddress } from '../../hooks/useSendToAddress';
import { useChat } from '../../helpers/chat/ChatProvider';
import { useScanActions, useScannableWallet } from '../../hooks/useScannableWallet';
import useAppState from '../../hooks/useAppState';
import { SizeClass, useSizeClass } from '../../modules/sizeClass';
import presentAlert from '../../components/Alert';
import loc from '../../loc';

let mockIsFocused = true;

jest.mock('@react-navigation/native', () => ({
  ...jest.requireActual('@react-navigation/native'),
  useIsFocused: () => mockIsFocused,
  useFocusEffect: jest.fn(),
}));
jest.mock('../../hooks/context/useStorage');
jest.mock('../../hooks/context/useSettings');
jest.mock('../../hooks/useExtendedNavigation');
jest.mock('../../hooks/context/useContacts');
jest.mock('../../hooks/useSendToAddress');
jest.mock('../../helpers/chat/ChatProvider');
jest.mock('../../hooks/useScannableWallet');
jest.mock('../../hooks/useAppState');
jest.mock('../../modules/sizeClass');
jest.mock('../../components/Alert');
jest.mock('../../modules/analytics', () => Object.assign(jest.fn(), { ENUM: {} }));
jest.mock('../../modules/currency', () => ({ satoshiToLocalCurrency: () => '$0.00' }));
jest.mock('../../components/SafeAreaSectionList', () => {
  const { SectionList } = require('react-native');
  return SectionList;
});
jest.mock('../../components/TestnetBadge', () => () => null);
jest.mock('../../components/ScanProgressBar', () => () => null);
jest.mock('../../components/Toast', () => () => null);

const mockUseStorage = useStorage as jest.Mock;
const mockUseSettings = useSettings as jest.Mock;
const mockUseExtendedNavigation = useExtendedNavigation as jest.Mock;
const mockUseContacts = useContacts as jest.Mock;
const mockUseSendToAddress = useSendToAddress as jest.Mock;
const mockUseChat = useChat as jest.Mock;
const mockUseScannableWallet = useScannableWallet as jest.Mock;
const mockUseScanActions = useScanActions as jest.Mock;
const mockUseAppState = useAppState as jest.Mock;
const mockUseSizeClass = useSizeClass as jest.Mock;
const mockPresentAlert = presentAlert as jest.Mock;

const makeWallet = ({ id = 'w1', backedUp = false, balance = 0, unconfirmed = 0 } = {}) => ({
  getID: () => id,
  getUserHasSavedExport: () => backedUp,
  getBalance: () => balance,
  getUnconfirmedBalance: () => unconfirmed,
  getPreferredBalanceUnit: () => BitcoinUnit.SATS,
});

const renderHome = () =>
  render(
    <NavigationContainer theme={ShroudDefaultTheme}>
      <WalletsList />
    </NavigationContainer>,
  );

describe('unit - WalletsList backup reminder', () => {
  let navigate: jest.Mock;

  const mockWallet = (opts?: Parameters<typeof makeWallet>[0]) => {
    const w = makeWallet(opts);
    mockUseStorage.mockReturnValue({
      wallets: [w],
      getTransactions: () => [],
      getBalance: () => w.getBalance(),
      refreshAllWalletTransactions: jest.fn().mockResolvedValue(undefined),
      saveToDisk: jest.fn().mockResolvedValue(undefined),
      scanState: { status: 'idle', progress: null, lastScannedBlock: 0 },
    });
  };

  beforeEach(() => {
    jest.clearAllMocks();
    resetUrgentBackupPromptSnooze();
    mockIsFocused = true;
    navigate = jest.fn();

    mockUseExtendedNavigation.mockReturnValue({ navigate, navigateToWalletsList: jest.fn() });
    mockUseSettings.mockReturnValue({ isBalanceHidden: false });
    mockUseContacts.mockReturnValue({ contactList: [] });
    mockUseSendToAddress.mockReturnValue(jest.fn());
    mockUseChat.mockReturnValue({ service: null, unavailable: 'off', peers: [] });
    mockUseScannableWallet.mockReturnValue(null);
    mockUseScanActions.mockReturnValue({ resume: jest.fn(), retry: jest.fn() });
    mockUseAppState.mockReturnValue({ currentAppState: 'active' });
    mockUseSizeClass.mockReturnValue({ sizeClass: SizeClass.Compact, isLarge: false });
  });

  it('shows the gentle reminder banner for an unbacked-up zero-balance wallet without popping a modal', () => {
    mockWallet({ backedUp: false, balance: 0 });
    const screen = renderHome();

    expect(screen.getByTestId('BackupReminderBanner')).toBeTruthy();
    expect(screen.getByText(loc.backup_reminder.banner_gentle_title)).toBeTruthy();
    expect(mockPresentAlert).not.toHaveBeenCalled();

    fireEvent.press(screen.getByTestId('BackupReminderBanner'));
    expect(navigate).toHaveBeenCalledWith('AddWalletRoot', {
      screen: 'PleaseBackup',
      params: { walletID: 'w1' },
    });
  });

  it('hides the banner and does not prompt once the wallet is backed up', () => {
    mockWallet({ backedUp: true, balance: BACKUP_URGENT_THRESHOLD_SATS * 5 });
    const screen = renderHome();

    expect(screen.queryByTestId('BackupReminderBanner')).toBeNull();
    expect(mockPresentAlert).not.toHaveBeenCalled();
  });

  it('escalates the banner and shows a firmer prompt once per session when balance becomes meaningful', async () => {
    mockWallet({ backedUp: false, balance: BACKUP_URGENT_THRESHOLD_SATS });
    const screen = renderHome();

    expect(screen.getByText(loc.backup_reminder.banner_urgent_title)).toBeTruthy();
    await waitFor(() => expect(mockPresentAlert).toHaveBeenCalledTimes(1));

    const [{ title, message, buttons }] = mockPresentAlert.mock.calls[0];
    expect(title).toBe(loc.backup_reminder.urgent_dialog_title);
    expect(message).toBe(loc.backup_reminder.urgent_dialog_message);

    // Re-rendering while snoozed does not re-open the modal, though the urgent banner stays visible.
    screen.rerender(
      <NavigationContainer theme={ShroudDefaultTheme}>
        <WalletsList />
      </NavigationContainer>,
    );
    expect(mockPresentAlert).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('BackupReminderBanner')).toBeTruthy();

    // Tapping "Back Up Now" launches the backup flow.
    await act(async () => {
      buttons.find((b: { text: string }) => b.text === loc.backup_reminder.urgent_dialog_action).onPress();
    });
    expect(navigate).toHaveBeenCalledWith('AddWalletRoot', {
      screen: 'PleaseBackup',
      params: { walletID: 'w1' },
    });
  });

  it('waits until the home screen is focused before showing the urgent prompt', () => {
    mockIsFocused = false;
    mockWallet({ backedUp: false, balance: BACKUP_URGENT_THRESHOLD_SATS });
    renderHome();

    expect(mockPresentAlert).not.toHaveBeenCalled();
  });
});
