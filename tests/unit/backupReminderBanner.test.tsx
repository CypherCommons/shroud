import React from 'react';
import { NavigationContainer } from '@react-navigation/native';
import { fireEvent, render } from '@testing-library/react-native';

import { BackupReminderBanner } from '../../components/BackupReminderBanner';
import { ShroudDefaultTheme } from '../../components/themes';
import loc from '../../loc';

const renderBanner = (urgency: 'gentle' | 'urgent', onPress: jest.Mock) =>
  render(
    <NavigationContainer theme={ShroudDefaultTheme}>
      <BackupReminderBanner urgency={urgency} onPress={onPress} />
    </NavigationContainer>,
  );

describe('unit - BackupReminderBanner', () => {
  it('renders gentle copy and invokes onPress', () => {
    const onPress = jest.fn();
    const screen = renderBanner('gentle', onPress);

    expect(screen.getByText(loc.backup_reminder.banner_gentle_title)).toBeTruthy();
    expect(screen.getByText(loc.backup_reminder.banner_gentle_subtitle)).toBeTruthy();

    fireEvent.press(screen.getByTestId('BackupReminderBanner'));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('renders urgent copy when balance has crossed the threshold', () => {
    const onPress = jest.fn();
    const screen = renderBanner('urgent', onPress);

    expect(screen.getByText(loc.backup_reminder.banner_urgent_title)).toBeTruthy();
    expect(screen.getByText(loc.backup_reminder.banner_urgent_subtitle)).toBeTruthy();

    fireEvent.press(screen.getByTestId('BackupReminderBanner'));
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});
