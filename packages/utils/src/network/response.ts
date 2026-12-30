const validHeight = (height: unknown): number => {
  if (
    typeof height !== 'number' ||
    !Number.isSafeInteger(height) ||
    height <= 0
  )
    throw new Error('Invalid network height');
  return height;
};

const validAmount = (amount: unknown): bigint => {
  if (typeof amount === 'bigint' && amount >= 0n) return amount;
  if (typeof amount === 'number' && Number.isSafeInteger(amount) && amount >= 0)
    return BigInt(amount);
  throw new Error('Invalid network balance');
};

const validPage = <T extends { total?: number; items?: unknown[] }>(
  page: T,
): T => {
  if (
    !page ||
    typeof page !== 'object' ||
    typeof page.total !== 'number' ||
    !Number.isSafeInteger(page.total) ||
    page.total < 0 ||
    (page.items !== undefined && !Array.isArray(page.items)) ||
    (page.total > 0 && !Array.isArray(page.items))
  )
    throw new Error('Invalid transaction page');
  return page;
};

export { validAmount, validHeight, validPage };
