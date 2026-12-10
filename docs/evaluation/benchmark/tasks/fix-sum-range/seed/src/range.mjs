export function sumRange(a, b) {
  let total = 0;
  for (let i = a; i < b; i += 1) total += i;
  return total;
}
