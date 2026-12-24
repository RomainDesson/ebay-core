import type { ListingFullDetails } from '../../contract';
import { invalidResponse, required } from '../ebayApi';
import { asArray, count, type OneOrMany, STOCK_IMAGE } from './tradingValues';

/** The GetItem fields read by include=details only. */
export interface TradingFullDetails {
  PictureDetails?: { PictureURL?: OneOrMany<string> };
  PrimaryCategory?: { CategoryID?: string; CategoryName?: string };
  ConditionID?: string;
  ConditionDisplayName?: string;
  ConditionDescription?: string;
  VATDetails?: { VATPercent?: string };
  SellerProfiles?: {
    SellerPaymentProfile?: { PaymentProfileID?: string; PaymentProfileName?: string };
    SellerShippingProfile?: { ShippingProfileID?: string; ShippingProfileName?: string };
    SellerReturnProfile?: { ReturnProfileID?: string; ReturnProfileName?: string };
  };
  Location?: string;
  PostalCode?: string;
  Country?: string;
  Regulatory?: {
    Manufacturer?: {
      CompanyName?: string;
      Street1?: string;
      Street2?: string;
      CityName?: string;
      PostalCode?: string;
      Country?: string;
      Phone?: string;
    };
  };
  DispatchTimeMax?: string;
  ListingType?: string;
  ListingDuration?: string;
}

type Named = { id: string; name: string };

const namedOf = (id: string | undefined, name: string | undefined, what: string): Named => ({
  id: required(id, `${what} id`),
  name: required(name, `${what} name`),
});

/** Neither id nor name: eBay sent nothing; only one of them: an invalid answer. */
const optionalNamedOf = (
  id: string | undefined,
  name: string | undefined,
  what: string,
): Named | null => (id || name ? namedOf(id, name, what) : null);

const conditionOf = (item: TradingFullDetails, what: string): ListingFullDetails['condition'] => {
  const condition = optionalNamedOf(item.ConditionID, item.ConditionDisplayName, what);
  return condition && { ...condition, description: item.ConditionDescription || null };
};

const vatPercentOf = (value: string | undefined, what: string): string | null => {
  if (value === undefined) return null;
  if (!/^\d+(\.\d+)?$/.test(value)) throw invalidResponse(`${what} invalid`);
  return value;
};

const policiesOf = (
  profiles: TradingFullDetails['SellerProfiles'],
  what: string,
): ListingFullDetails['policies'] => {
  const payment = profiles?.SellerPaymentProfile;
  const shipping = profiles?.SellerShippingProfile;
  const returns = profiles?.SellerReturnProfile;
  return {
    payment: optionalNamedOf(
      payment?.PaymentProfileID,
      payment?.PaymentProfileName,
      `${what} payment policy`,
    ),
    shipping: optionalNamedOf(
      shipping?.ShippingProfileID,
      shipping?.ShippingProfileName,
      `${what} shipping policy`,
    ),
    returns: optionalNamedOf(
      returns?.ReturnProfileID,
      returns?.ReturnProfileName,
      `${what} return policy`,
    ),
  };
};

const manufacturerOf = (
  regulatory: TradingFullDetails['Regulatory'],
): ListingFullDetails['manufacturer'] => {
  const manufacturer = regulatory?.Manufacturer;
  // An empty <Manufacturer/> is no manufacturer.
  if (!manufacturer) return null;
  return {
    companyName: manufacturer.CompanyName || null,
    street1: manufacturer.Street1 || null,
    street2: manufacturer.Street2 || null,
    city: manufacturer.CityName || null,
    postalCode: manufacturer.PostalCode || null,
    country: manufacturer.Country || null,
    phone: manufacturer.Phone || null,
  };
};

/** The `details` block of listing `id`: a whitelist, never the seller's nor a bidder's data. */
export const toFullDetails = (item: TradingFullDetails, id: string): ListingFullDetails => {
  const what = `listing ${id}`;
  return {
    photos: asArray(item.PictureDetails?.PictureURL).filter(
      (url) => url !== '' && !STOCK_IMAGE.test(url),
    ),
    category: namedOf(
      item.PrimaryCategory?.CategoryID,
      item.PrimaryCategory?.CategoryName,
      `${what} category`,
    ),
    condition: conditionOf(item, `${what} condition`),
    vatPercent: vatPercentOf(item.VATDetails?.VATPercent, `${what} VAT percent`),
    policies: policiesOf(item.SellerProfiles, what),
    location: {
      city: item.Location || null,
      postalCode: item.PostalCode || null,
      country: required(item.Country, `${what} country`),
    },
    manufacturer: manufacturerOf(item.Regulatory),
    dispatchDays:
      item.DispatchTimeMax === undefined
        ? null
        : count(item.DispatchTimeMax, `${what} dispatch time`),
    format: required(item.ListingType, `${what} format`),
    duration: required(item.ListingDuration, `${what} duration`),
  };
};
