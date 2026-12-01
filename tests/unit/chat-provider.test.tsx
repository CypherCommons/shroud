import { renderHook } from '@testing-library/react-native';

import { ChatProvider, useChat } from '../../helpers/chat/ChatProvider';
import { deriveChatIdentity } from '../../helpers/chat/identity';

let mockWallets: unknown[] = [];
jest.mock('../../hooks/context/useStorage', () => ({ useStorage: () => ({ wallets: mockWallets, walletsInitialized: true }) }));
jest.mock('../../hooks/context/useSettings', () => ({ useSettings: () => ({ isChatEnabled: true, isTorOnly: false }) }));
jest.mock('../../hooks/context/useContacts', () => ({ useContacts: () => ({ contactList: [] }) }));
// Deriving the identity is the first thing a start does; it stops there.
jest.mock('../../helpers/chat/identity', () => ({
  deriveChatIdentity: jest.fn(() => {
    throw new Error('stop');
  }),
}));

describe('ChatProvider', () => {
  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));

  it.each([
    ['bitcoin', 'network', 0],
    ['testnet4', 'network', 0],
    ['signet', undefined, 1],
  ])('on %s chat is unavailable=%s and starts %i time(s)', (id, unavailable, starts) => {
    mockWallets = [{ getID: () => 'w', getNetworkConfig: () => ({ id }), _getSeed: () => Buffer.alloc(0) }];
    const { result } = renderHook(() => useChat(), { wrapper: ChatProvider });
    expect(result.current.unavailable).toBe(unavailable);
    expect(result.current.service).toBeUndefined();
    expect(deriveChatIdentity).toHaveBeenCalledTimes(starts);
  });
});
