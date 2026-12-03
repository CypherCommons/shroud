import React from 'react';
import { Pressable, StyleSheet } from 'react-native';

import loc from '../loc';
import ScanQRIcon from './icons/ScanQRIcon';
import { shadowSm, useTheme } from './themes';

interface FieldScanButtonProps {
  onPress: () => void;
  testID?: string;
}

// The scan button in an address field's trailing slot. The send screen and the contact form share
// it, so scanning an address looks the same on both.
const FieldScanButton: React.FC<FieldScanButtonProps> = ({ onPress, testID }) => {
  const { colors } = useTheme();

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={loc.wallets.scan_qr_code}
      onPress={onPress}
      style={[styles.button, { backgroundColor: colors.background }]}
      testID={testID}
    >
      <ScanQRIcon color={colors.brandPrimary} size={20} />
    </Pressable>
  );
};

export default FieldScanButton;

const styles = StyleSheet.create({
  button: {
    width: 32,
    height: 32,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    ...shadowSm,
  },
});
