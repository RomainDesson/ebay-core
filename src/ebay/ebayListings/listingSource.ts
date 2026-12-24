import type { ListingContent, ListingFullDetails } from '../../contract';
import { required } from '../ebayApi';
import { asArray, type OneOrMany, type TradingNameValue } from './tradingValues';

interface TradingCompatibility {
  // eBay may send an empty <NameValueList/>, parsed as a string.
  NameValueList?: OneOrMany<TradingNameValue | string>;
  CompatibilityNotes?: string;
}

interface TradingParty {
  CompanyName?: string;
  Street1?: string;
  Street2?: string;
  CityName?: string;
  StateOrProvince?: string;
  PostalCode?: string;
  Country?: string;
  Phone?: string;
  Email?: string;
  ContactURL?: string;
}

/** The GetItem fields a listing source reads, beyond the public detail. */
export interface TradingSourceFields {
  ItemCompatibilityList?: { Compatibility?: OneOrMany<TradingCompatibility> };
  ProductListingDetails?: { EAN?: string };
  Regulatory?: {
    Manufacturer?: TradingParty;
    ResponsiblePersons?: { ResponsiblePerson?: OneOrMany<TradingParty> };
  };
}

/** A manufacturer or a responsible person (GPSR); a field eBay does not send is undefined. */
export type SourceParty = {
  companyName?: string;
  street1?: string;
  street2?: string;
  city?: string;
  stateOrProvince?: string;
  postalCode?: string;
  country?: string;
  phone?: string;
  email?: string;
  contactUrl?: string;
};

/** Values kept apart: one may hold a comma, so the public joined form can't be split back. */
export type SourceCompatibility = {
  attributes: Array<{ name: string; values: string[] }>;
  notes?: string;
};

/** A listing as read to build another request from it: internal, never a public answer. */
export type ListingSource = Omit<ListingContent, 'compatibilities' | 'details'> & {
  details: ListingFullDetails;
  compatibilities: SourceCompatibility[];
  /** As eBay sends it, possibly a text such as "Does not apply". */
  ean?: string;
  manufacturer?: SourceParty;
  responsiblePersons: SourceParty[];
};

export const compatibilityAttributes = (compatibility: TradingCompatibility): TradingNameValue[] =>
  asArray(compatibility.NameValueList).filter(
    (entry): entry is TradingNameValue => typeof entry === 'object',
  );

const toCompatibility = (compatibility: TradingCompatibility): SourceCompatibility => ({
  attributes: compatibilityAttributes(compatibility).map((attribute) => {
    const values = asArray(attribute.Value).filter(Boolean);
    // Without its value, the compatibility would cover more vehicles than the source.
    required(values[0], 'compatibility attribute value');
    return { name: required(attribute.Name, 'compatibility attribute'), values };
  }),
  notes: compatibility.CompatibilityNotes || undefined,
});

/** An empty element is no party. */
const partiesOf = (parties: OneOrMany<TradingParty> | undefined): SourceParty[] =>
  asArray(parties)
    .map((party) => ({
      companyName: party.CompanyName || undefined,
      street1: party.Street1 || undefined,
      street2: party.Street2 || undefined,
      city: party.CityName || undefined,
      stateOrProvince: party.StateOrProvince || undefined,
      postalCode: party.PostalCode || undefined,
      country: party.Country || undefined,
      phone: party.Phone || undefined,
      email: party.Email || undefined,
      contactUrl: party.ContactURL || undefined,
    }))
    .filter((party) => Object.values(party).some(Boolean));

export const toSourceFields = (
  item: TradingSourceFields,
): Pick<ListingSource, 'compatibilities' | 'ean' | 'manufacturer' | 'responsiblePersons'> => ({
  compatibilities: asArray(item.ItemCompatibilityList?.Compatibility).map(toCompatibility),
  ean: item.ProductListingDetails?.EAN,
  manufacturer: partiesOf(item.Regulatory?.Manufacturer)[0],
  responsiblePersons: partiesOf(item.Regulatory?.ResponsiblePersons?.ResponsiblePerson),
});
