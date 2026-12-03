import DeeplinkSchemaMatch from '../class/deeplink-schema-match';
import presentAlert from '../components/Alert';
import loc from '../loc';
import { HapticFeedbackTypes } from '../modules/hapticFeedback';
import { scanErrorMessage } from './scanErrorMessage';

type PaymentRequest = ReturnType<typeof DeeplinkSchemaMatch.decodeBitcoinUri>;

/**
 * The payment request in a scanned code, for a form that fills in who to pay. A code that isn't one
 * gets the alert the home scanner shows, and comes back undefined.
 */
export const paymentRequestFromScan = (data: string): PaymentRequest | undefined => {
  const destination = DeeplinkSchemaMatch.destinationFor(data);
  if ('send' in destination) return DeeplinkSchemaMatch.decodeBitcoinUri(destination.send);

  presentAlert({
    title: loc.errors.error,
    // a setelectrumserver link is only acted on from home
    message: scanErrorMessage('error' in destination ? destination.error : 'unrecognized'),
    hapticFeedback: HapticFeedbackTypes.NotificationError,
  });
  return undefined;
};
