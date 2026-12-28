export function sumUniqueCredits(entries) {
  let total = 0;
  for (const entry of entries) total += entry.amount;
  return total;
}
