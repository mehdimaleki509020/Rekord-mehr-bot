// Dey 1405: amounts in million toman, net of tax and returns.
export const SELLER_RATE = .02;
export const SUPERVISOR_RATE = .005;
export const BUDGET_M = 500;
export function sellerTarget(personalRecord, topThree = personalRecord) {
  if (personalRecord == null || topThree == null || Number(personalRecord) < 0 || Number(topThree) < 0) return -1;
  return Math.max(0, Number(personalRecord), Number(topThree));
}
export function sellerBonus(target, actual) {
  return Number.isFinite(Number(target)) && Number(target) >= 0 && Number.isFinite(Number(actual)) ? SELLER_RATE * Math.max(0, Number(actual) - Number(target)) : 0;
}
export function supervisorBonus(record, actual) {
  return Number.isFinite(Number(record)) && Number(record) >= 0 && Number.isFinite(Number(actual)) ? SUPERVISOR_RATE * Math.max(0, Number(actual) - Number(record)) : 0;
}
