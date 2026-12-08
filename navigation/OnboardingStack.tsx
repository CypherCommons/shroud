import React from 'react';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import OnboardingScreen from '../screen/wallets/OnboardingScreen';
import { PortraitOnlyOptions } from './orientation';

type OnboardingStackParamList = {
  OnboardingMain: undefined;
};

const Stack = createNativeStackNavigator<OnboardingStackParamList>();

const OnboardingStack = () => {
  return (
    <Stack.Navigator
      screenOptions={{ ...PortraitOnlyOptions, headerShown: false, gestureEnabled: false, headerBackVisible: false }}
      initialRouteName="OnboardingMain"
    >
      <Stack.Screen name="OnboardingMain" component={OnboardingScreen} />
    </Stack.Navigator>
  );
};
export default OnboardingStack;
