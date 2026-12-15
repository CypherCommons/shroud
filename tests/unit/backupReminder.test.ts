import {
  BACKUP_URGENT_THRESHOLD_SATS,
  clearUrgentBackupPromptSnooze,
  getBackupReminderUrgency,
  getWalletBackupExposureSats,
  isUrgentBackupPromptSnoozed,
  resetUrgentBackupPromptSnooze,
  shouldPromptUrgentBackup,
  snoozeUrgentBackupPrompt,
} from '../../helpers/backupReminder';
import type { BackupReminderUrgency } from '../../helpers/backupReminder';

describe('unit - backupReminder', () => {
  beforeEach(() => {
    resetUrgentBackupPromptSnooze();
  });

  describe('getBackupReminderUrgency', () => {
    test.each<{ isBackedUp: boolean; balanceSats: number; expected: BackupReminderUrgency }>([
      { isBackedUp: true, balanceSats: 0, expected: 'none' },
      { isBackedUp: true, balanceSats: BACKUP_URGENT_THRESHOLD_SATS, expected: 'none' },
      { isBackedUp: true, balanceSats: 10_000_000, expected: 'none' },
      { isBackedUp: false, balanceSats: -1, expected: 'gentle' },
      { isBackedUp: false, balanceSats: 0, expected: 'gentle' },
      { isBackedUp: false, balanceSats: BACKUP_URGENT_THRESHOLD_SATS - 1, expected: 'gentle' },
      { isBackedUp: false, balanceSats: BACKUP_URGENT_THRESHOLD_SATS, expected: 'urgent' },
      { isBackedUp: false, balanceSats: BACKUP_URGENT_THRESHOLD_SATS + 50_000, expected: 'urgent' },
    ])('returns $expected when isBackedUp=$isBackedUp and balanceSats=$balanceSats', ({ isBackedUp, balanceSats, expected }) => {
      expect(getBackupReminderUrgency(isBackedUp, balanceSats)).toBe(expected);
    });
  });

  describe('getWalletBackupExposureSats', () => {
    test.each<{ balance: number; unconfirmed: number; expected: number }>([
      { balance: 0, unconfirmed: 0, expected: 0 },
      { balance: 50_000, unconfirmed: 60_000, expected: 110_000 },
      { balance: 50_000, unconfirmed: -10_000, expected: 50_000 },
      { balance: -5_000, unconfirmed: 0, expected: 0 },
      { balance: -5_000, unconfirmed: 25_000, expected: 25_000 },
    ])('computes $expected sats for balance=$balance, unconfirmed=$unconfirmed', ({ balance, unconfirmed, expected }) => {
      expect(getWalletBackupExposureSats({ getBalance: () => balance, getUnconfirmedBalance: () => unconfirmed })).toBe(expected);
    });
  });

  describe('session snooze and shouldPromptUrgentBackup', () => {
    it('prompts only when unbacked up, at or above threshold, and not snoozed for that wallet', () => {
      expect(shouldPromptUrgentBackup('w1', false, 0)).toBe(false);
      expect(shouldPromptUrgentBackup('w1', true, BACKUP_URGENT_THRESHOLD_SATS)).toBe(false);
      expect(shouldPromptUrgentBackup('w1', false, BACKUP_URGENT_THRESHOLD_SATS)).toBe(true);

      snoozeUrgentBackupPrompt('w1');
      expect(isUrgentBackupPromptSnoozed('w1')).toBe(true);
      expect(shouldPromptUrgentBackup('w1', false, BACKUP_URGENT_THRESHOLD_SATS)).toBe(false);
      expect(shouldPromptUrgentBackup('w2', false, BACKUP_URGENT_THRESHOLD_SATS)).toBe(true);

      clearUrgentBackupPromptSnooze('w1');
      expect(shouldPromptUrgentBackup('w1', false, BACKUP_URGENT_THRESHOLD_SATS)).toBe(true);
    });
  });
});
