import { invalid } from './core.js';

type Decoder<T> = (value: unknown) => T;
type Shape = Record<string, Decoder<unknown>>;

export function fields<S extends Shape>(shape: S): Decoder<{ [K in keyof S]: ReturnType<S[K]> }> {
  return value => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid();
    const record = value as Record<string, unknown>;
    if (Object.keys(record).some(key => !Object.hasOwn(shape, key))) throw invalid();
    return Object.fromEntries(Object.entries(shape).map(([key, decode]) => [
      key, decode(Object.hasOwn(record, key) ? record[key] : undefined),
    ])) as { [K in keyof S]: ReturnType<S[K]> };
  };
}

export function requestBody<T>(raw: Buffer | undefined, decode: Decoder<T>) {
  let input: unknown;
  try {
    input = JSON.parse(raw?.toString('utf8') || '');
  } catch {
    throw invalid();
  }
  return decode(input);
}

export const string: Decoder<string> = value => {
  if (value == null) return '';
  if (typeof value !== 'string') throw invalid();
  return value;
};

export const integer: Decoder<number> = value => {
  if (value == null) return 0;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < -2147483648 || value > 2147483647) throw invalid();
  return value;
};

export const boolean: Decoder<boolean | null> = value => {
  if (value == null) return null;
  if (typeof value !== 'boolean') throw invalid();
  return value;
};

export const bytes: Decoder<Buffer> = value => {
  const text = string(value).replace(/[\r\n]/g, '');
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) throw invalid();
  return Buffer.from(text, 'base64');
};

export const optional = <T>(decode: Decoder<T>): Decoder<T | undefined> =>
  value => value == null ? undefined : decode(value);

export function validateAvatarPng(value?: string) {
  if (!value) return;
  if (value.length > 43692) throw invalid();
  const png = Buffer.from(value, 'base64');
  if (png.length < 33 || png.length > 32768 || png.toString('base64') !== value ||
      png.subarray(0, 16).toString('hex') !== '89504e470d0a1a0a0000000d49484452' ||
      ![png.readUInt32BE(16), png.readUInt32BE(20)].every(size => size > 0 && size <= 512)) throw invalid();
}

export const array = <T>(decode: Decoder<T>): Decoder<T[]> => value => {
  if (value == null) return [];
  if (!Array.isArray(value)) throw invalid();
  return value.map(decode);
};
