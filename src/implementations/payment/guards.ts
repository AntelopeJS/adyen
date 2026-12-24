export type Guard<T> = (value: unknown) => value is T;

type Fields<T> = { [K in keyof T]-?: Guard<T[K]> };

export function IsObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function IsText(value: unknown): value is string {
  return typeof value === "string";
}

export function IsCount(value: unknown): value is number {
  return typeof value === "number";
}

export function Optional<T>(guard: Guard<T>): Guard<T | undefined> {
  return (value): value is T | undefined => value === undefined || guard(value);
}

export function ListOf<T>(guard: Guard<T>): Guard<T[]> {
  return (value): value is T[] =>
    Array.isArray(value) && value.every((item) => guard(item));
}

export function ObjectWith<T>(fields: Fields<T>): Guard<T> {
  return (value): value is T => {
    if (!IsObject(value)) return false;
    for (const key in fields) {
      const field = Object.prototype.hasOwnProperty.call(value, key)
        ? value[key]
        : undefined;
      if (!fields[key](field)) return false;
    }
    return true;
  };
}
