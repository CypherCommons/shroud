import React from 'react';
import { NavigationContainer } from '@react-navigation/native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';

import ContactEdit from '../../screen/contacts/ContactEdit';
import { ContactInput, validateContact } from '../../class/contacts';
import presentAlert from '../../components/Alert';
import { scanQrHelper } from '../../helpers/scan-qr';
import { scanErrorMessage } from '../../helpers/scanErrorMessage';
import { useContacts } from '../../hooks/context/useContacts';
import { useExtendedNavigation } from '../../hooks/useExtendedNavigation';
import loc from '../../loc';
import { HapticFeedbackTypes } from '../../modules/hapticFeedback';
import { SP_MAINNET, SP_SIGNET } from '../fixtures/addresses';

jest.mock('../../hooks/context/useContacts');
jest.mock('../../hooks/useExtendedNavigation');
jest.mock('../../components/Alert');
jest.mock('../../modules/hapticFeedback');
jest.mock('../../helpers/scan-qr');
// Hand-rolled for the same reasons as in sendDetails.test.tsx: the scroll view needs insets.
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: ({ children }: { children: React.ReactNode }) => children,
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  useSafeAreaFrame: () => ({ x: 0, y: 0, width: 320, height: 640 }),
}));
// Mutable so a test can open the form for a contact that already exists.
const mockRoute: { params: { mode: 'add'; address?: string } | { mode: 'edit'; address: string } } = { params: { mode: 'add' } };
jest.mock('@react-navigation/native', () => ({
  ...jest.requireActual('@react-navigation/native'),
  useRoute: () => mockRoute,
}));

// A mainnet address the send screen can pay, but not a silent payment one, so it can't be a contact.
const ONCHAIN_MAINNET = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';

const navigation = { setOptions: jest.fn(), goBack: jest.fn(), dispatch: jest.fn() };

const renderScreen = () =>
  render(
    <NavigationContainer>
      <ContactEdit />
    </NavigationContainer>,
  );

// Presses the field's scan button and hands the form a code the way the scanner does.
const scan = async (code: string) => {
  (scanQrHelper as jest.Mock).mockResolvedValueOnce(code);
  fireEvent.press(screen.getByTestId('ContactScanButton'));
  await act(async () => {});
};

const address = () => screen.getByTestId('ContactAddressInput').props.value;

beforeEach(() => {
  jest.clearAllMocks();
  mockRoute.params = { mode: 'add' };
  (useExtendedNavigation as jest.Mock).mockReturnValue(navigation);
  // The real verdict over an empty address book, so the form says what it would on a device.
  (useContacts as jest.Mock).mockReturnValue({
    getContact: () => undefined,
    saveContact: jest.fn(),
    validate: (input: ContactInput) => validateContact({}, input),
  });
});

describe('unit - ContactEdit scanning', () => {
  it('offers the scanner only while the address is empty, as the send screen does', () => {
    renderScreen();
    expect(screen.getByTestId('ContactScanButton')).toBeTruthy();

    fireEvent.changeText(screen.getByTestId('ContactAddressInput'), SP_MAINNET);
    expect(screen.queryByTestId('ContactScanButton')).toBeNull();

    fireEvent.changeText(screen.getByTestId('ContactAddressInput'), '');
    expect(screen.getByTestId('ContactScanButton')).toBeTruthy();
  });

  it('opens with no scanner when editing a contact, until its address is cleared', () => {
    mockRoute.params = { mode: 'edit', address: SP_MAINNET };
    renderScreen();
    expect(screen.queryByTestId('ContactScanButton')).toBeNull();

    fireEvent.changeText(screen.getByTestId('ContactAddressInput'), '');
    expect(screen.getByTestId('ContactScanButton')).toBeTruthy();
  });

  it('fills in a scanned address', async () => {
    renderScreen();
    await scan(SP_MAINNET);

    expect(scanQrHelper).toHaveBeenCalledTimes(1);
    expect(address()).toBe(SP_MAINNET);
    expect(screen.getByText(loc.contacts.address_valid)).toBeTruthy();
    expect(presentAlert).not.toHaveBeenCalled();
  });

  it('keeps only the address from a scanned payment request', async () => {
    renderScreen();
    fireEvent.changeText(screen.getByTestId('ContactNameInput'), 'Alice');
    await scan(`bitcoin:${SP_MAINNET}?amount=0.0001&label=Coffee`);

    expect(address()).toBe(SP_MAINNET);
    // the request's label describes the payment, not the payee, so the typed name stands
    expect(screen.getByTestId('ContactNameInput').props.value).toBe('Alice');
    expect(presentAlert).not.toHaveBeenCalled();
  });

  it('says why a scanned code is no address, in the words the other scanners use', async () => {
    renderScreen();

    await scan('lnbc1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypq');
    expect(presentAlert).toHaveBeenLastCalledWith({
      title: loc.errors.error,
      message: scanErrorMessage('unrecognized'),
      hapticFeedback: HapticFeedbackTypes.NotificationError,
    });

    await scan(`bitcoin:${SP_SIGNET}`);
    expect(presentAlert).toHaveBeenLastCalledWith({
      title: loc.errors.error,
      message: scanErrorMessage('wrong_network'),
      hapticFeedback: HapticFeedbackTypes.NotificationError,
    });
    expect(address()).toBe('');
  });

  it('leaves an address that is not a silent payment one to the field verdict, as if it were pasted', async () => {
    renderScreen();
    await scan(ONCHAIN_MAINNET);

    expect(address()).toBe(ONCHAIN_MAINNET);
    expect(screen.getByText(loc.contacts.address_invalid)).toBeTruthy();
    expect(presentAlert).not.toHaveBeenCalled();
  });
});
