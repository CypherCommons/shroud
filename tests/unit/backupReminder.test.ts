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

describe('unit - backupReminder', () => {
  beforeEach(() => {
    resetUrgentBackupPromptSnooze();
  });

  describe('getBackupReminderUrgency', () => {
    it('returns none when wallet is backed up regardless of balance', () => {
      expect(getBackupReminderUrgency(true, 0)).toBe('none');
      expect(getBackupReminderUrgency(true, BACKUP_URGENT_THRESHOLD_SATS)).toBe('none');
      expect(getBackupReminderUrgency(true, 10_000_000)).toBe('none');
    });

    it('returns gentle for unbacked-up wallets below the urgent threshold', () => {
      expect(getBackupReminderUrgency(false, 0)).toBe('gentle');
      expect(getBackupReminderUrgency(false, BACKUP_URGENT_THRESHOLD_SATS - 1)).toBe('gentle');
    });

    it('returns urgent for unbacked-up wallets at or above the urgent threshold', () => {
      expect(getBackupReminderUrgency(false, BACKUP_URGENT_THRESHOLD_SATS)).toBe('urgent');
      expect(getBackupReminderUrgency(false, BACKUP_URGENT_THRESHOLD_SATS + 50_000)).toBe('urgent');
    });
  });

  describe('getWalletBackupExposureSats', () => {
    it('includes positive unconfirmed incoming balance without double-counting negative outgoing balance', () => {
      expect(getWalletBackupExposureSats({ getBalance: () => 50_000, getUnconfirmedBalance: () => 60_000 })).toBe(110_000);
      expect(getWalletBackupExposureSats({ getBalance: () => 50_000, getUnconfirmedBalance: () => -10_000 })).toBe(50_000);
      expect(getWalletBackupExposureSats({ getBalance: () => 0, getUnconfirmedBalance: () => 0 })).toBe(0);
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
