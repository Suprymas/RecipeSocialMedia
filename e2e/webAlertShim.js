// Test-only shim: react-native-web implements Alert.alert as an empty function,
// so on the web build no error message would ever appear. For the web E2E run
// this forwards Alert.alert to window.alert (which the test runner records)
// and then presses the alert's default button, like tapping "OK" on Android.
import { Alert, Platform } from 'react-native';

if (Platform.OS === 'web' && typeof window !== 'undefined') {
  Alert.alert = (title, message, buttons) => {
    window.alert([title, message].filter(Boolean).join('\n'));
    const button = (buttons ?? []).find((b) => b.style !== 'cancel');
    button?.onPress?.();
  };
}
