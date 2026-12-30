const withRequestTimeout = async <T>(
  request: Promise<T>,
  limit: number,
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Network request timed out')),
          limit,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const limitClient = <T extends object>(client: T, limit?: number): T => {
  if (limit === undefined) return client;
  return new Proxy(client, {
    get(target, property) {
      const value = Reflect.get(target, property);
      if (typeof value === 'function') {
        return async (...args: unknown[]) => {
          const result = await withRequestTimeout(
            Promise.resolve().then(() => value.apply(target, args)),
            limit,
          );
          if (
            typeof result === 'string' &&
            property !== 'sendTransactionAsBytes'
          )
            throw new Error('Unexpected text from network source');
          return result;
        };
      }
      if (value && typeof value === 'object') return limitClient(value, limit);
      return value;
    },
  });
};

export { limitClient, withRequestTimeout };
