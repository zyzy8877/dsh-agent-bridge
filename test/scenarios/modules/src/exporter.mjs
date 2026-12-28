import { createReceipt } from './producer.mjs';
export function exportReceipt(amount, currency) {
  const receipt = createReceipt(amount, currency);
  return { minorUnits: receipt.amount, currencyCode: receipt.currency };
}
