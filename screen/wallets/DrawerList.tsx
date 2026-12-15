import { DrawerContentScrollView, DrawerContentComponentProps } from '@react-navigation/drawer';
import React, { memo, useCallback, useMemo } from 'react';
import { InteractionManager, StyleSheet, ViewStyle } from 'react-native';
import type { TWallet } from '../../class/wallets/types';
import { BackupReminderBanner } from '../../components/BackupReminderBanner';
import { Header } from '../../components/Header';
import { useTheme } from '../../components/themes';
import { WalletCarouselItem } from '../../components/WalletsCarousel';
import { getBackupReminderUrgency, getWalletBackupExposureSats } from '../../helpers/backupReminder';
import loc from '../../loc';
import { useStorage } from '../../hooks/context/useStorage';

const DrawerList: React.FC<DrawerContentComponentProps> = memo((props: DrawerContentComponentProps) => {
  const drawerNavigation = props.navigation;
  const { wallets } = useStorage();
  const { colors } = useTheme();

  const stylesHook = useMemo(
    () =>
      StyleSheet.create({
        root: { backgroundColor: colors.background } as ViewStyle,
      }),
    [colors.background],
  );

  const handleClick = useCallback(
    (item?: TWallet) => {
      if (item?.getID) {
        InteractionManager.runAfterInteractions(() => {
          drawerNavigation.navigate('DetailViewStackScreensStack', {
            screen: 'WalletsList',
          });
          drawerNavigation.closeDrawer();
        });
      }
    },
    [drawerNavigation],
  );

  const wallet = wallets[0];
  const backupUrgency = wallet ? getBackupReminderUrgency(wallet.getUserHasSavedExport(), getWalletBackupExposureSats(wallet)) : 'none';

  const openBackup = useCallback(() => {
    if (!wallet) return;
    drawerNavigation.closeDrawer();
    drawerNavigation.navigate('AddWalletRoot', {
      screen: 'PleaseBackup',
      params: { walletID: wallet.getID() },
    });
  }, [drawerNavigation, wallet]);

  return (
    <DrawerContentScrollView
      {...props}
      contentContainerStyle={stylesHook.root}
      contentInsetAdjustmentBehavior="automatic"
      automaticallyAdjustContentInsets={true}
      showsHorizontalScrollIndicator={false}
      showsVerticalScrollIndicator={false}
      directionalLockEnabled
    >
      <Header leftText={loc.wallets.list_title} />
      {wallet && <WalletCarouselItem item={wallet} onPress={handleClick} horizontal={false} />}
      {backupUrgency !== 'none' && <BackupReminderBanner urgency={backupUrgency} onPress={openBackup} style={styles.backupBanner} />}
    </DrawerContentScrollView>
  );
});

const styles = StyleSheet.create({
  backupBanner: {
    marginHorizontal: 16,
    marginTop: 12,
  },
});

export default DrawerList;
