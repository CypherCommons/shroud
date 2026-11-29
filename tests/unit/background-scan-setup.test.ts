import AsyncStorage from '@react-native-async-storage/async-storage';

import { isBackgroundScanningEnabledByUser } from '../../helpers/silent-payments/BackgroundScanSetup.ts';

const mockStorageIsEncrypted = jest.fn();

jest.mock('../../class', () => ({
  ShroudApp: { getInstance: () => ({ storageIsEncrypted: () => mockStorageIsEncrypted() }) },
}));

describe('isBackgroundScanningEnabledByUser', () => {
  beforeEach(() => AsyncStorage.clear());

  it('stays off behind a storage password until the user turns it on', async () => {
    // Background scanning keeps the scan key in a keychain entry the storage password does not
    // protect, so with a password it must be a deliberate choice, not the default.
    mockStorageIsEncrypted.mockResolvedValue(true);
    expect(await isBackgroundScanningEnabledByUser()).toBe(false);

    await AsyncStorage.setItem('background_scan_user_pref', 'on');
    expect(await isBackgroundScanningEnabledByUser()).toBe(true);
  });

  it('is on by default without a storage password', async () => {
    mockStorageIsEncrypted.mockResolvedValue(false);
    expect(await isBackgroundScanningEnabledByUser()).toBe(true);
  });
});
