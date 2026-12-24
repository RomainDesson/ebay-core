import { randomBytes } from 'node:crypto';
import type { ListingValidation } from '../../contract';
import { AppError } from '../../errors';
import type { ListingSource, SourceParty } from '../ebayListings';
import type { BusinessPolicies } from '../ebayPolicies';

/** What the new listing does not take from its source. */
export interface ListingRequest {
  title: string;
  price: string;
  quantityAvailable: number;
  marketplaceId: string;
  /** Business policies of the account the listing is checked for. */
  policyIds: BusinessPolicies;
}

/** Incomplete source data, left out of the request. */
type OmittedData = ListingValidation['omitted'][number];

/**
 * Names of the source's business policies. Refuses a source the request can't be built from:
 * ended, with variations, not fixed-price or without its three policies, in that order.
 */
export const requiredPolicyNames = ({
  status,
  hasVariations,
  details: { format, policies },
}: ListingSource): BusinessPolicies => {
  if (status === 'ENDED') throw new AppError('LISTING_ENDED', 'Listing already ended');
  if (hasVariations) {
    throw new AppError('LISTING_HAS_VARIATIONS', 'Listings with variations are not supported');
  }
  if (format !== 'FixedPriceItem') {
    throw new AppError('LISTING_NOT_SUPPORTED', 'Only fixed-price listings are supported', {
      details: { reason: 'NOT_FIXED_PRICE' },
    });
  }
  const { payment, shipping, returns } = policies;
  if (!payment || !shipping || !returns) {
    const types = Object.entries({ PAYMENT: payment, SHIPPING: shipping, RETURN: returns })
      .filter(([, policy]) => !policy)
      .map(([type]) => type);
    throw new AppError(
      'LISTING_NOT_SUPPORTED',
      `The listing has no ${types.join(', ')} business policy`,
      { details: { reason: 'NO_BUSINESS_POLICY', types } },
    );
  }
  return { payment: payment.name, shipping: shipping.name, returns: returns.name };
};

const nonEmpty = <T>(list: T[]): T[] | undefined => (list.length > 0 ? list : undefined);

const addressOf = (party: SourceParty) => {
  const { street1, street2, city, stateOrProvince, postalCode, country } = party;
  if (!street1 || !city || !postalCode || !country) return undefined;
  return {
    addressLine1: street1,
    addressLine2: street2,
    city,
    stateOrProvince,
    postalCode,
    country,
  };
};

/** An address eBay did not send at all is absent, not incomplete. */
const hasAddressData = (party: SourceParty): boolean =>
  [
    party.street1,
    party.street2,
    party.city,
    party.stateOrProvince,
    party.postalCode,
    party.country,
  ].some(Boolean);

const contactOf = ({ phone, email, contactUrl }: SourceParty) => {
  // eBay refuses the whole request for one URL without protocol.
  const url = contactUrl?.match(/^https?:\/\/.+/i)?.[0];
  return phone || email || url ? { phone, email, contactUrl: url } : undefined;
};

/** The party as eBay takes it; incomplete data is left out and added to `omitted`. */
const partyOf = (
  party: SourceParty,
  kind: 'MANUFACTURER' | 'RESPONSIBLE_PERSON',
  omitted: Set<OmittedData>,
) => {
  if (!party.companyName) {
    omitted.add(kind);
    return [];
  }
  const address = addressOf(party);
  if (!address && hasAddressData(party)) omitted.add(`${kind}_ADDRESS`);
  return [{ companyName: party.companyName, address, contact: contactOf(party) }];
};

const regulatoryOf = (source: ListingSource, omitted: Set<OmittedData>) => {
  const [manufacturer] = source.manufacturer
    ? partyOf(source.manufacturer, 'MANUFACTURER', omitted)
    : [];
  const responsiblePersons = source.responsiblePersons
    .flatMap((person) => partyOf(person, 'RESPONSIBLE_PERSON', omitted))
    .map((person) => ({ ...person, personTypes: ['EU_RESPONSIBLE_PERSON'] }));
  return manufacturer || responsiblePersons.length > 0
    ? { manufacturer, responsiblePersons: nonEmpty(responsiblePersons) }
    : undefined;
};

const productOf = (source: ListingSource, title: string) => {
  const { category, condition, photos } = source.details;
  const itemCompatibilities = source.compatibilities
    .filter(({ attributes }) => attributes.length > 0)
    .map(({ attributes, notes }) => ({ compatibilities: attributes, compatibilityNotes: notes }));
  return {
    title,
    description: source.description ?? undefined,
    aspects: nonEmpty(
      source.specifics
        .map(({ name, values }) => ({ name, values: values.filter(Boolean) }))
        .filter(({ values }) => values.length > 0),
    ),
    categories: { primaryCategoryId: category.id },
    // eBay refuses the whole request for one http photo.
    imageUrls: nonEmpty(photos.map((url) => url.replace(/^http:/, 'https:'))),
    itemCondition: condition
      ? { conditionId: condition.id, conditionDescription: condition.description ?? undefined }
      : undefined,
    listingCompatibilities: itemCompatibilities.length > 0 ? { itemCompatibilities } : undefined,
  };
};

/** Never the eBay catalog product: it would replace the title and the description. */
const productIdentifiersOf = (ean: string | undefined) =>
  ean && /^\d{13}$/.test(ean)
    ? { productIdentifiers: { globalIdentifiers: { ean }, includeEbayProductDetails: false } }
    : undefined;

/**
 * eBay's CreateListingInput, for validation only: the mode is a constant here, no argument
 * changes it. Absent data is undefined (dropped by JSON); too long or invalid data is sent as is,
 * for eBay to refuse it with its own message.
 */
export const buildCreateListingInput = (
  source: ListingSource,
  { title, price, quantityAvailable, marketplaceId, policyIds }: ListingRequest,
) => {
  const omitted = new Set<OmittedData>();
  const { location, vatPercent } = source.details;
  const input = {
    idempotencyKey: randomBytes(16).toString('hex').toUpperCase(),
    marketplace: marketplaceId,
    options: { operationMode: 'VALIDATE' as const },
    sku: source.sku ?? undefined,
    product: productOf(source, title),
    listingItems: {
      items: [
        {
          itemTerms: {
            availability: { quantityAvailable },
            pricingTerms: { fixedPrice: price },
          },
          product: productIdentifiersOf(source.ean),
        },
      ],
    },
    listingTerms: {
      listingFormat: 'FIXED_PRICE',
      lifecycleTerms: { listingDurationInDays: 'GTC' },
      itemLocation: {
        country: location.country,
        location: location.city ?? undefined,
        postalCode: location.postalCode ?? undefined,
      },
      taxTerms: vatPercent === null ? undefined : { vatPercentage: vatPercent },
      paymentTerms: { businessPolicyId: policyIds.payment },
      returnTerms: { businessPolicyId: policyIds.returns },
      fulfillmentTerms: {
        shippingTerms: { businessPolicy: { businessPolicyId: policyIds.shipping } },
      },
      regulatory: regulatoryOf(source, omitted),
    },
  };
  return { input, omitted: [...omitted] };
};
