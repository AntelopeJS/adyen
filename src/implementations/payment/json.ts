import { type Guard, IsObject } from "./guards";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | JsonObject;

export interface JsonObject {
  [key: string]: JsonValue;
}

export const IsJsonObject: Guard<JsonObject> = (value): value is JsonObject =>
  IsObject(value) && Object.values(value).every((each) => isJson(each));

function isJson(value: unknown): value is JsonValue {
  if (Array.isArray(value)) return value.every((each) => isJson(each));
  if (typeof value === "object" && value !== null) return IsJsonObject(value);
  return (
    value === null || ["string", "number", "boolean"].includes(typeof value)
  );
}

export function ParseJson(text: string): JsonValue | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isJson(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
