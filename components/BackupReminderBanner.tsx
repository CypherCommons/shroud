import React from 'react';
import { StyleProp, StyleSheet, Text, TouchableOpacity, View, ViewStyle } from 'react-native';
import { ClashFont } from '../constants/fonts';
import { BackupReminderUrgency } from '../helpers/backupReminder';
import loc from '../loc';
import ChevronRightIcon from './icons/ChevronRightIcon';
import KeyIcon from './icons/KeyIcon';
import { useTheme } from './themes';

interface BackupReminderBannerProps {
  urgency: Exclude<BackupReminderUrgency, 'none'>;
  onPress: () => void;
  style?: StyleProp<ViewStyle>;
}

const BackupReminderBanner: React.FC<BackupReminderBannerProps> = ({ urgency, onPress, style }) => {
  const { colors } = useTheme();
  const isUrgent = urgency === 'urgent';

  const title = isUrgent ? loc.backup_reminder.banner_urgent_title : loc.backup_reminder.banner_gentle_title;
  const subtitle = isUrgent ? loc.backup_reminder.banner_urgent_subtitle : loc.backup_reminder.banner_gentle_subtitle;

  const containerColors = isUrgent
    ? { backgroundColor: colors.surfaceCaution, borderColor: colors.textWarning }
    : { backgroundColor: colors.surfaceSubtle, borderColor: colors.accentSubtle };
  const iconBadgeColor = isUrgent ? colors.background : colors.surfaceBrandTint;
  const iconColor = isUrgent ? colors.textCaution : colors.brandPrimary;
  const titleColor = isUrgent ? colors.textCaution : colors.textPrimary;
  const subtitleColor = isUrgent ? colors.textCaution : colors.textMuted;
  const chevronColor = isUrgent ? colors.textCaution : colors.iconSecondary;

  return (
    <TouchableOpacity
      style={[styles.container, containerColors, style]}
      onPress={onPress}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityLabel={`${title}. ${subtitle}`}
      testID="BackupReminderBanner"
    >
      <View style={[styles.iconBadge, { backgroundColor: iconBadgeColor }]}>
        <KeyIcon size={48} color={iconColor} />
      </View>
      <View style={styles.textColumn}>
        <Text style={[styles.title, { color: titleColor }]} numberOfLines={1}>
          {title}
        </Text>
        <Text style={[styles.subtitle, { color: subtitleColor }]} numberOfLines={2}>
          {subtitle}
        </Text>
      </View>
      <ChevronRightIcon color={chevronColor} />
    </TouchableOpacity>
  );
};

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 12,
  },
  iconBadge: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  textColumn: {
    flex: 1,
    gap: 2,
  },
  title: {
    fontFamily: ClashFont.medium,
    fontSize: 14,
    lineHeight: 19,
  },
  subtitle: {
    fontFamily: ClashFont.regular,
    fontSize: 12,
    lineHeight: 17,
  },
});

export default BackupReminderBanner;
