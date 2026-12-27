export const select = (value, keys) =>
  value
    ? Object.fromEntries(
        keys.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]]),
      )
    : null;
