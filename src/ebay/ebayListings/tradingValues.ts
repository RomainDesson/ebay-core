import { invalidResponse } from '../ebayApi';

/** The XML parser gives one element as an object, several as an array. */
export type OneOrMany<T> = T | T[];

export type TradingNameValue = { Name?: string; Value?: OneOrMany<string> };

export const asArray = <T>(value: OneOrMany<T> | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

/** `what` names the listing (and the variation): the item id tells which listing eBay sent wrong. */
export const count = (value: string | undefined, what: string): number => {
  if (value === undefined || !/^\d+$/.test(value)) throw invalidResponse(`${what} invalid`);
  return Number(value);
};

/** eBay's placeholder for a listing without photo (e.g. pics.ebaystatic.com/aw/pics/stockimage1.jpg). */
export const STOCK_IMAGE = /^https:\/\/[^/]*ebaystatic\.com\/.*\/stockimage\d*\.\w+$/;
