/**
 * Policy and session-scoped prompt state for deferred wallet backup reminders.
 *
 * New wallets land straight on the home screen without blocking on seed backup.
 * Until the user completes recovery-phrase verification (`userHasSavedExport`),
 * the home screen keeps a persistent reminder visible:
 * - below `BACKUP_URGENT_THRESHOLD_SATS`: calm reminder banner
 * - at or above `BACKUP_URGENT_THRESHOLD_SATS`: escalated banner plus a firmer
 *   modal prompt (shown once per app session per wallet so dismissing it never
 *   traps the user in a loop while they navigate around the app).
 */

/** 0.001 BTC: above dust/micro-tests, low enough to protect real funds. */
export const BACKUP_URGENT_THRESHOLD_SATS = 100_000;

export type BackupReminderUrgency = 'none' | 'gentle' | 'urgent';

const snoozedUrgentPromptWalletIds = new Set<string>();

/**
 * Total unbacked sats at risk for a wallet. Positive unconfirmed deposits count immediately so
 * incoming funds trigger urgent protection before their first confirmation; negative unconfirmed
 * balances are already netted into `getBalance()`.
 */
export const getWalletBackupExposureSats = (wallet: { getBalance(): number; getUnconfirmedBalance(): number }): number =>
  Math.max(0, wallet.getBalance()) + Math.max(0, wallet.getUnconfirmedBalance());

export const getBackupReminderUrgency = (isBackedUp: boolean, balanceSats: number): BackupReminderUrgency => {
  if (isBackedUp) return 'none';
  return balanceSats >= BACKUP_URGENT_THRESHOLD_SATS ? 'urgent' : 'gentle';
};

export const isUrgentBackupPromptSnoozed = (walletID: string): boolean => snoozedUrgentPromptWalletIds.has(walletID);

export const snoozeUrgentBackupPrompt = (walletID: string): void => {
  snoozedUrgentPromptWalletIds.add(walletID);
};

export const clearUrgentBackupPromptSnooze = (walletID: string): void => {
  snoozedUrgentPromptWalletIds.delete(walletID);
};

export const resetUrgentBackupPromptSnooze = (): void => {
  snoozedUrgentPromptWalletIds.clear();
};

export const shouldPromptUrgentBackup = (walletID: string, isBackedUp: boolean, balanceSats: number): boolean =>
  getBackupReminderUrgency(isBackedUp, balanceSats) === 'urgent' && !isUrgentBackupPromptSnoozed(walletID);
