import { createReceipt } from './producer.mjs';
export function terminalReceipt(amount, currency) {
  const receipt = createReceipt(amount, currency);
  return `${receipt.currency} ${receipt.amount}`;
}
