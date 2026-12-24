import type { AppError } from '../../errors';
import { EBAY_CONFIG } from '../../testing/fixtures';
import { createEbayApi, type EbayHttpRequest } from '../ebayApi';
import { fetchListingSource } from '../ebayListings';
import { buildCreateListingInput, requiredPolicyNames } from '.';

const ITEM_ID = '110553212345';
const SELLER = 'seller_shop';
const PHOTO_1 = 'https://i.ebayimg.com/images/g/EXEMPLE1/s-l1600.jpg';
const STOCK = 'https://pics.ebaystatic.com/aw/pics/stockimage1.jpg';

const REQUEST = {
  title: 'Alternateur 12V 90A compatible exemple',
  price: '49.90',
  quantityAvailable: 3,
  marketplaceId: 'EBAY_FR',
  policyIds: { payment: '9000000001', returns: '9000000002', shipping: '9000000003' },
};

/** XML elements by eBay name; a value is inserted as is, so entities are written escaped. */
const xml = (fields: Record<string, string | undefined>) =>
  Object.entries(fields)
    .map(([name, value]) => (value === undefined ? '' : `<${name}>${value}</${name}>`))
    .join('');

const nameValue = (name: string, ...values: string[]) =>
  `<NameValueList><Name>${name}</Name>${values.map((value) => `<Value>${value}</Value>`).join('')}</NameValueList>`;

const PROFILES = xml({
  SellerPaymentProfile: xml({
    PaymentProfileID: '1001',
    PaymentProfileName: 'Paiement immédiat',
  }),
  SellerShippingProfile: xml({ ShippingProfileID: '2001', ShippingProfileName: 'Livraison 48h' }),
  SellerReturnProfile: xml({ ReturnProfileID: '3001', ReturnProfileName: 'Retours 30 jours' }),
});

const ADDRESS_FIELDS = {
  Street1: "1 rue de l'Exemple",
  CityName: 'Villeneuve',
  PostalCode: '00000',
  Country: 'FR',
};

const MANUFACTURER = xml({
  CompanyName: 'Exemple SA',
  ...ADDRESS_FIELDS,
  Email: 'contact@example.com',
});

const RESPONSIBLE_PERSON = xml({
  CompanyName: 'Responsable Exemple',
  ContactURL: 'https://example.com/contact',
});

const regulatory = ({
  manufacturer,
  persons = [],
}: {
  manufacturer?: string;
  persons?: string[];
}) =>
  xml({
    Manufacturer: manufacturer,
    ResponsiblePersons: persons.length
      ? persons.map((person) => `<ResponsiblePerson>${person}</ResponsiblePerson>`).join('')
      : undefined,
  });

/** The fields every listing of these tests carries: nothing optional. */
const REQUIRED: Record<string, string | undefined> = {
  ItemID: ITEM_ID,
  Title: 'Titre de la source',
  Quantity: '9',
  Seller: xml({ UserID: SELLER }),
  SellingStatus:
    '<CurrentPrice currencyID="EUR">12.50</CurrentPrice><ListingStatus>Active</ListingStatus>',
  PrimaryCategory: xml({ CategoryID: '177697', CategoryName: 'Alternateurs' }),
  Country: 'FR',
  ListingType: 'FixedPriceItem',
  ListingDuration: 'GTC',
  SellerProfiles: PROFILES,
};

const getItemResponse = (fields: Record<string, string | undefined> = {}) =>
  `<?xml version="1.0" encoding="UTF-8"?><GetItemResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack><Item>${xml({ ...REQUIRED, ...fields })}</Item></GetItemResponse>`;

/** Every field the request is built from, plus data that must never reach it. */
const COMPLETE: Record<string, string | undefined> = {
  SKU: 'TEST-SKU-001',
  Description: '&lt;p&gt;Pièce d&apos;exemple.&lt;/p&gt;',
  ItemSpecifics: nameValue('Marque', 'Exemple') + nameValue('Numéro de pièce fabricant', 'EX-001'),
  PictureDetails: xml({ PictureURL: PHOTO_1 }),
  ConditionID: '3000',
  ConditionDisplayName: 'Occasion',
  ConditionDescription: 'Testé, bon état.',
  ItemCompatibilityList: `<Compatibility>${nameValue('Make', 'MarqueTest')}${nameValue('Model', 'Modèle 1')}${nameValue('Engine', '1995 ccm, 120 KW, 163 PS')}<CompatibilityNotes>Côté gauche</CompatibilityNotes></Compatibility>`,
  ProductListingDetails: xml({
    EAN: '0000000000000',
    ProductReferenceID: 'CATALOG-PRODUCT',
    IncludeeBayProductDetails: 'true',
  }),
  Location: 'Villeneuve',
  PostalCode: '00000',
  VATDetails: xml({ VATPercent: '20.0' }),
  Regulatory: regulatory({ manufacturer: MANUFACTURER, persons: [RESPONSIBLE_PERSON] }),
  SellingStatus:
    '<CurrentPrice currencyID="EUR">12.50</CurrentPrice><ListingStatus>Active</ListingStatus><HighBidder><UserID>PRIVATE_MARKER_BIDDER</UserID><Email>PRIVATE_MARKER_BIDDER_EMAIL</Email></HighBidder>',
  BusinessSellerDetails:
    '<Email>PRIVATE_MARKER_SELLER</Email><Address><Street1>PRIVATE_MARKER_STREET</Street1><Phone>PRIVATE_MARKER_PHONE</Phone></Address>',
};

const COMPLETE_INPUT = {
  idempotencyKey: expect.stringMatching(/^[0-9A-F]{32}$/),
  marketplace: 'EBAY_FR',
  options: { operationMode: 'VALIDATE' },
  sku: 'TEST-SKU-001',
  product: {
    title: 'Alternateur 12V 90A compatible exemple',
    description: "<p>Pièce d'exemple.</p>",
    aspects: [
      { name: 'Marque', values: ['Exemple'] },
      { name: 'Numéro de pièce fabricant', values: ['EX-001'] },
    ],
    categories: { primaryCategoryId: '177697' },
    imageUrls: [PHOTO_1],
    itemCondition: { conditionId: '3000', conditionDescription: 'Testé, bon état.' },
    listingCompatibilities: {
      itemCompatibilities: [
        {
          compatibilities: [
            { name: 'Make', values: ['MarqueTest'] },
            { name: 'Model', values: ['Modèle 1'] },
            { name: 'Engine', values: ['1995 ccm, 120 KW, 163 PS'] },
          ],
          compatibilityNotes: 'Côté gauche',
        },
      ],
    },
  },
  listingItems: {
    items: [
      {
        itemTerms: {
          availability: { quantityAvailable: 3 },
          pricingTerms: { fixedPrice: '49.90' },
        },
        product: {
          productIdentifiers: {
            globalIdentifiers: { ean: '0000000000000' },
            includeEbayProductDetails: false,
          },
        },
      },
    ],
  },
  listingTerms: {
    listingFormat: 'FIXED_PRICE',
    lifecycleTerms: { listingDurationInDays: 'GTC' },
    itemLocation: { country: 'FR', location: 'Villeneuve', postalCode: '00000' },
    taxTerms: { vatPercentage: '20.0' },
    paymentTerms: { businessPolicyId: '9000000001' },
    returnTerms: { businessPolicyId: '9000000002' },
    fulfillmentTerms: {
      shippingTerms: { businessPolicy: { businessPolicyId: '9000000003' } },
    },
    regulatory: {
      manufacturer: {
        companyName: 'Exemple SA',
        address: {
          addressLine1: "1 rue de l'Exemple",
          city: 'Villeneuve',
          postalCode: '00000',
          country: 'FR',
        },
        contact: { email: 'contact@example.com' },
      },
      responsiblePersons: [
        {
          companyName: 'Responsable Exemple',
          personTypes: ['EU_RESPONSIBLE_PERSON'],
          contact: { contactUrl: 'https://example.com/contact' },
        },
      ],
    },
  },
};

/** A real ebay-api client over a fake HTTP layer: GetItem answers `response`. */
const readSource = async (response: string) => {
  const request = {
    instance: {},
    get: jest.fn().mockRejectedValue(new Error('unexpected get')),
    post: jest.fn().mockResolvedValue({ data: response }),
    postForm: jest.fn().mockRejectedValue(new Error('unexpected postForm')),
    put: jest.fn().mockRejectedValue(new Error('unexpected put')),
    delete: jest.fn().mockRejectedValue(new Error('unexpected delete')),
  };
  const client = createEbayApi(EBAY_CONFIG, {
    marketplaceId: 'EBAY_FR',
    request: request as unknown as EbayHttpRequest,
  });
  client.OAuth2.setCredentials({ access_token: 'access', refresh_token: 'refresh' });
  const source = await fetchListingSource(client, ITEM_ID, async () => SELLER);
  return { source, request };
};

/** The request built from a listing with `fields`, as it is serialized to eBay. */
const build = async (fields: Record<string, string | undefined> = {}, request = REQUEST) => {
  const { source } = await readSource(getItemResponse(fields));
  const { input, omitted } = buildCreateListingInput(source, request);
  return { input: JSON.parse(JSON.stringify(input)), omitted };
};

const refusalOf = async (fields: Record<string, string | undefined>) => {
  const { source } = await readSource(getItemResponse(fields));
  try {
    requiredPolicyNames(source);
  } catch (error) {
    return error as AppError;
  }
  throw new Error('expected a refusal');
};

describe('listing validation request', () => {
  describe('reading the source listing', () => {
    it('should read it with a single GetItem: description, specifics and compatibilities', async () => {
      // Given
      const response = getItemResponse(COMPLETE);

      // When
      const { request } = await readSource(response);

      // Then
      expect(request.post).toHaveBeenCalledTimes(1);
      const [, body, options] = request.post.mock.calls[0];
      expect(options.headers['X-EBAY-API-CALL-NAME']).toBe('GetItem');
      expect(body).toContain('ItemReturnDescription');
      expect(body).toContain('IncludeItemSpecifics');
      expect(body).toContain('IncludeItemCompatibilityList');
    });

    it("should answer NOT_FOUND for another seller's listing", async () => {
      // Given
      const response = getItemResponse({ Seller: xml({ UserID: 'someone_else' }) });

      // When
      const reading = readSource(response);

      // Then
      await expect(reading).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });

  describe('unreadable source', () => {
    it.each([
      ['neither name nor value', '<Name></Name><Value></Value>'],
      ['a name without value', '<Name>Model</Name>'],
      ['a value without name', '<Value>Modèle 1</Value>'],
    ])('should reject a compatibility attribute with %s', async (_label, attribute) => {
      // Given
      const response = getItemResponse({
        ItemCompatibilityList: `<Compatibility>${nameValue('Make', 'MarqueTest')}<NameValueList>${attribute}</NameValueList></Compatibility>`,
      });

      // When
      const reading = readSource(response);

      // Then
      await expect(reading).rejects.toMatchObject({ code: 'EBAY_API_ERROR' });
    });
  });

  describe('complete listing', () => {
    it('should build the whole request from the listing and the given values', async () => {
      // Given
      const fields = COMPLETE;

      // When
      const { input } = await build(fields);

      // Then
      expect(input).toEqual(COMPLETE_INPUT);
    });
  });

  describe('missing data', () => {
    const MINIMAL_INPUT = {
      idempotencyKey: expect.stringMatching(/^[0-9A-F]{32}$/),
      marketplace: 'EBAY_FR',
      options: { operationMode: 'VALIDATE' },
      product: { title: REQUEST.title, categories: { primaryCategoryId: '177697' } },
      listingItems: {
        items: [
          {
            itemTerms: {
              availability: { quantityAvailable: 3 },
              pricingTerms: { fixedPrice: '49.90' },
            },
          },
        ],
      },
      listingTerms: {
        listingFormat: 'FIXED_PRICE',
        lifecycleTerms: { listingDurationInDays: 'GTC' },
        itemLocation: { country: 'FR' },
        paymentTerms: { businessPolicyId: '9000000001' },
        returnTerms: { businessPolicyId: '9000000002' },
        fulfillmentTerms: {
          shippingTerms: { businessPolicy: { businessPolicyId: '9000000003' } },
        },
      },
    };

    it.each([
      ['eBay leaves the fields out', {}],
      [
        'eBay sends the fields empty',
        {
          SKU: '',
          Description: '',
          ItemSpecifics: '',
          PictureDetails: '',
          ConditionDescription: '',
          ItemCompatibilityList: '',
          ProductListingDetails: xml({ EAN: '' }),
          Location: '',
          PostalCode: '',
          Regulatory: xml({ Manufacturer: '', ResponsiblePersons: '' }),
        },
      ],
    ])('should omit every optional field when %s', async (_label, fields) => {
      // Given
      const listing = fields;

      // When
      const { input, omitted } = await build(listing);

      // Then
      expect(input).toEqual(MINIMAL_INPUT);
      expect(omitted).toEqual([]);
    });

    it('should omit the condition description alone when the condition has none', async () => {
      // Given
      const fields = { ConditionID: '1000', ConditionDisplayName: 'Neuf' };

      // When
      const { input } = await build(fields);

      // Then
      expect(input.product.itemCondition).toEqual({ conditionId: '1000' });
    });

    it('should leave out the empty values of a specific, and a specific without any', async () => {
      // Given
      const fields = {
        ItemSpecifics:
          nameValue('Couleur', '', 'Noir') + nameValue('Vide', '') + nameValue('Sans valeur'),
      };

      // When
      const { input } = await build(fields);

      // Then
      expect(input.product.aspects).toEqual([{ name: 'Couleur', values: ['Noir'] }]);
    });
  });

  describe('texts', () => {
    it('should decode every text of the source exactly once', async () => {
      // Given
      const fields = {
        SKU: 'A&amp;amp;B',
        ItemSpecifics: nameValue('Type &amp;amp; usage', 'R&amp;amp;D'),
        ConditionID: '3000',
        ConditionDisplayName: 'Occasion',
        ConditionDescription: 'Rayure &amp;amp; trace',
        ItemCompatibilityList: `<Compatibility>${nameValue('Make', 'M&amp;amp;M')}<CompatibilityNotes>G &amp;amp; D</CompatibilityNotes></Compatibility>`,
        Location: 'Villeneuve &amp;amp; Fils',
        Regulatory: regulatory({
          manufacturer: xml({ CompanyName: 'Acme &amp;amp; Co' }),
        }),
      };

      // When
      const { input } = await build(fields);

      // Then
      expect(input.sku).toBe('A&amp;B');
      expect(input.product.aspects).toEqual([{ name: 'Type &amp; usage', values: ['R&amp;D'] }]);
      expect(input.product.itemCondition.conditionDescription).toBe('Rayure &amp; trace');
      expect(input.product.listingCompatibilities.itemCompatibilities).toEqual([
        {
          compatibilities: [{ name: 'Make', values: ['M&amp;M'] }],
          compatibilityNotes: 'G &amp; D',
        },
      ]);
      expect(input.listingTerms.itemLocation.location).toBe('Villeneuve &amp; Fils');
      expect(input.listingTerms.regulatory.manufacturer.companyName).toBe('Acme &amp; Co');
    });

    it.each([
      ['escaped HTML', '&lt;p&gt;Pièce &amp;amp; boîtier&lt;/p&gt;', '<p>Pièce &amp; boîtier</p>'],
      ['a CDATA section', '<![CDATA[<p>A &amp; B</p>]]>', '<p>A &amp; B</p>'],
    ])('should decode an HTML description sent as %s only once', async (_label, sent, expected) => {
      // Given
      const fields = { Description: sent };

      // When
      const { input } = await build(fields);

      // Then
      expect(input.product.description).toBe(expected);
    });
  });

  describe('photos', () => {
    const photo = (name: string) => `https://i.ebayimg.com/images/g/${name}/s-l1600.jpg`;

    it('should keep the order of eBay, over https, without the stock image', async () => {
      // Given
      const fields = {
        PictureDetails: [
          photo('B'),
          STOCK,
          'http://i.ebayimg.com/images/g/C/s-l1600.jpg',
          photo('A'),
        ]
          .map((url) => `<PictureURL>${url}</PictureURL>`)
          .join(''),
      };

      // When
      const { input } = await build(fields);

      // Then
      expect(input.product.imageUrls).toEqual([photo('B'), photo('C'), photo('A')]);
    });
  });

  describe("eBay's lengths", () => {
    it('should send a SKU longer than 50 characters as is, for eBay to refuse it', async () => {
      // Given
      const sku = 'S'.repeat(51);

      // When
      const { input } = await build({ SKU: sku });

      // Then
      expect(input.sku).toBe(sku);
    });
  });

  describe('compatibilities', () => {
    it('should keep a value holding commas whole, and two values separate', async () => {
      // Given
      const fields = {
        ItemCompatibilityList: `<Compatibility><NameValueList/>${nameValue('Engine', '1995 ccm, 120 KW, 163 PS')}${nameValue('Year', '2010', '2011')}</Compatibility><Compatibility>${nameValue('Make', 'MarqueTest')}</Compatibility>`,
      };

      // When
      const { input } = await build(fields);

      // Then
      expect(input.product.listingCompatibilities).toEqual({
        itemCompatibilities: [
          {
            compatibilities: [
              { name: 'Engine', values: ['1995 ccm, 120 KW, 163 PS'] },
              { name: 'Year', values: ['2010', '2011'] },
            ],
          },
          { compatibilities: [{ name: 'Make', values: ['MarqueTest'] }] },
        ],
      });
    });
  });

  describe('EAN', () => {
    it.each(['Non applicable', 'Does not apply', '000000000000', '00000000000000'])(
      'should not send "%s", which is not a 13-digit EAN',
      async (ean) => {
        // Given
        const fields = { ProductListingDetails: xml({ EAN: ean }) };

        // When
        const { input } = await build(fields);

        // Then
        expect(input.listingItems.items).toEqual([
          {
            itemTerms: {
              availability: { quantityAvailable: 3 },
              pricingTerms: { fixedPrice: '49.90' },
            },
          },
        ]);
      },
    );
  });

  describe('product safety (GPSR)', () => {
    const manufacturerFrom = async (fields: Record<string, string | undefined>) => {
      const { input, omitted } = await build({
        Regulatory: regulatory({ manufacturer: xml(fields) }),
      });
      return { manufacturer: input.listingTerms.regulatory?.manufacturer, omitted };
    };

    const personsFrom = async (...persons: Array<Record<string, string | undefined>>) => {
      const { input, omitted } = await build({
        Regulatory: regulatory({ persons: persons.map(xml) }),
      });
      return { persons: input.listingTerms.regulatory?.responsiblePersons, omitted };
    };

    const ADDRESS = {
      addressLine1: "1 rue de l'Exemple",
      city: 'Villeneuve',
      postalCode: '00000',
      country: 'FR',
    };

    it('should send every address line and contact eBay gives', async () => {
      // Given
      const fields = {
        CompanyName: 'Exemple SA',
        ...ADDRESS_FIELDS,
        Street2: 'Bâtiment B',
        StateOrProvince: 'Région Exemple',
        Phone: '0000000000',
        Email: 'contact@example.com',
        ContactURL: 'https://example.com/contact',
      };

      // When
      const { manufacturer, omitted } = await manufacturerFrom(fields);

      // Then
      expect(manufacturer).toEqual({
        companyName: 'Exemple SA',
        address: { ...ADDRESS, addressLine2: 'Bâtiment B', stateOrProvince: 'Région Exemple' },
        contact: {
          phone: '0000000000',
          email: 'contact@example.com',
          contactUrl: 'https://example.com/contact',
        },
      });
      expect(omitted).toEqual([]);
    });

    it('should send a manufacturer without any contact, without a contact block', async () => {
      // Given
      const fields = { CompanyName: 'Exemple SA', ...ADDRESS_FIELDS };

      // When
      const { manufacturer } = await manufacturerFrom(fields);

      // Then
      expect(manufacturer).toEqual({ companyName: 'Exemple SA', address: ADDRESS });
    });

    it('should not send a contact URL without protocol, keeping the other contacts', async () => {
      // Given
      const party = {
        CompanyName: 'Exemple SA',
        Email: 'contact@example.com',
        ContactURL: 'www.example.com/contact',
      };

      // When
      const manufacturer = await manufacturerFrom(party);
      const responsible = await personsFrom(party);

      // Then
      expect(manufacturer.manufacturer.contact).toEqual({ email: 'contact@example.com' });
      expect(responsible.persons[0].contact).toEqual({ email: 'contact@example.com' });
      // None of the four values means "contact left out": the party itself is sent.
      expect(manufacturer.omitted).toEqual([]);
      expect(responsible.omitted).toEqual([]);
    });

    it('should send no contact block when the only contact is a URL without protocol', async () => {
      // Given
      const party = { CompanyName: 'Exemple SA', ContactURL: 'www.example.com/contact' };

      // When
      const { manufacturer } = await manufacturerFrom(party);
      const { persons } = await personsFrom(party);

      // Then
      expect(manufacturer).toEqual({ companyName: 'Exemple SA' });
      expect(persons).toEqual([
        { companyName: 'Exemple SA', personTypes: ['EU_RESPONSIBLE_PERSON'] },
      ]);
    });

    it('should omit and report a manufacturer without company name', async () => {
      // Given
      const fields = { ...ADDRESS_FIELDS, Email: 'contact@example.com' };

      // When
      const { manufacturer, omitted } = await manufacturerFrom(fields);

      // Then
      expect(manufacturer).toBeUndefined();
      expect(omitted).toEqual(['MANUFACTURER']);
    });

    it.each(Object.keys(ADDRESS_FIELDS))(
      'should omit and report a manufacturer address without %s',
      async (missing) => {
        // Given
        const fields = {
          CompanyName: 'Exemple SA',
          ...ADDRESS_FIELDS,
          [missing]: undefined,
          Email: 'contact@example.com',
        };

        // When
        const { manufacturer, omitted } = await manufacturerFrom(fields);

        // Then
        expect(manufacturer).toEqual({
          companyName: 'Exemple SA',
          contact: { email: 'contact@example.com' },
        });
        expect(omitted).toEqual(['MANUFACTURER_ADDRESS']);
      },
    );

    it('should send every responsible person, in eBay order, with its address', async () => {
      // Given
      const first = { CompanyName: 'Premier', ...ADDRESS_FIELDS, Phone: '0000000000' };
      const second = { CompanyName: 'Second', ...ADDRESS_FIELDS, Email: 'rp@example.com' };

      // When
      const { persons, omitted } = await personsFrom(first, second);

      // Then
      expect(persons).toEqual([
        {
          companyName: 'Premier',
          personTypes: ['EU_RESPONSIBLE_PERSON'],
          address: ADDRESS,
          contact: { phone: '0000000000' },
        },
        {
          companyName: 'Second',
          personTypes: ['EU_RESPONSIBLE_PERSON'],
          address: ADDRESS,
          contact: { email: 'rp@example.com' },
        },
      ]);
      expect(omitted).toEqual([]);
    });

    it('should omit responsible persons without company name, and report it once', async () => {
      // Given
      const nameless = { ...ADDRESS_FIELDS, Email: 'rp@example.com' };

      // When
      const { persons, omitted } = await personsFrom(nameless, nameless);

      // Then
      expect(persons).toBeUndefined();
      expect(omitted).toEqual(['RESPONSIBLE_PERSON']);
    });

    it('should omit incomplete responsible person addresses, and report it once', async () => {
      // Given
      const partial = { CompanyName: 'Responsable', Street1: '1 rue', Email: 'rp@example.com' };

      // When
      const { persons, omitted } = await personsFrom(partial, partial);

      // Then
      const person = {
        companyName: 'Responsable',
        personTypes: ['EU_RESPONSIBLE_PERSON'],
        contact: { email: 'rp@example.com' },
      };
      expect(persons).toEqual([person, person]);
      expect(omitted).toEqual(['RESPONSIBLE_PERSON_ADDRESS']);
    });
  });

  describe('empty product safety blocks', () => {
    it('should treat blocks holding only empty elements as absent, reporting nothing', async () => {
      // Given
      const empty = xml({ CompanyName: '', Street1: '', Email: '' });
      const fields = { Regulatory: regulatory({ manufacturer: empty, persons: [empty, ''] }) };

      // When
      const { input, omitted } = await build(fields);

      // Then
      expect(input.listingTerms).not.toHaveProperty('regulatory');
      expect(omitted).toEqual([]);
    });
  });

  describe('validation mode and idempotency key', () => {
    it('should stay in VALIDATE whatever else the caller passes', async () => {
      // Given
      const request = {
        ...REQUEST,
        mode: 'EXECUTE',
        operationMode: 'EXECUTE',
        options: { operationMode: 'EXECUTE' },
        idempotencyKey: 'chosen-by-the-caller',
      };

      // When
      const { input } = await build({}, request);

      // Then
      expect(input.options).toEqual({ operationMode: 'VALIDATE' });
      expect(input.idempotencyKey).toMatch(/^[0-9A-F]{32}$/);
    });

    it('should draw a new idempotency key for every request', async () => {
      // Given
      const { source } = await readSource(getItemResponse());

      // When
      const first = buildCreateListingInput(source, REQUEST);
      const second = buildCreateListingInput(source, REQUEST);

      // Then
      expect(first.input.idempotencyKey).not.toBe(second.input.idempotencyKey);
    });
  });

  describe('source refusals', () => {
    const VARIATIONS = xml({
      Variation: `<StartPrice currencyID="EUR">10.00</StartPrice><Quantity>1</Quantity>`,
    });
    const ENDED =
      '<CurrentPrice currencyID="EUR">12.50</CurrentPrice><ListingStatus>Completed</ListingStatus>';

    it('should give the policy names of an accepted listing, decoded once', async () => {
      // Given
      const fields = { SellerProfiles: PROFILES.replace('48h', '&amp;amp; 48h') };
      const { source } = await readSource(getItemResponse(fields));

      // When
      const names = requiredPolicyNames(source);

      // Then
      expect(names).toEqual({
        payment: 'Paiement immédiat',
        shipping: 'Livraison &amp; 48h',
        returns: 'Retours 30 jours',
      });
    });

    it.each([
      ['an ended listing', { SellingStatus: ENDED }, 'LISTING_ENDED', undefined],
      [
        'a listing with variations',
        { Variations: VARIATIONS },
        'LISTING_HAS_VARIATIONS',
        undefined,
      ],
      [
        'an auction',
        { ListingType: 'Chinese' },
        'LISTING_NOT_SUPPORTED',
        { reason: 'NOT_FIXED_PRICE' },
      ],
      [
        'a listing without any business policy',
        { SellerProfiles: undefined },
        'LISTING_NOT_SUPPORTED',
        { reason: 'NO_BUSINESS_POLICY', types: ['PAYMENT', 'SHIPPING', 'RETURN'] },
      ],
      [
        'a listing without payment policy',
        {
          SellerProfiles: PROFILES.replace(/<SellerPaymentProfile>.*<\/SellerPaymentProfile>/, ''),
        },
        'LISTING_NOT_SUPPORTED',
        { reason: 'NO_BUSINESS_POLICY', types: ['PAYMENT'] },
      ],
      [
        'an ended auction with variations and no policy (ended first)',
        {
          SellingStatus: ENDED,
          Variations: VARIATIONS,
          ListingType: 'Chinese',
          SellerProfiles: undefined,
        },
        'LISTING_ENDED',
        undefined,
      ],
      [
        'an auction with variations (variations before format)',
        { Variations: VARIATIONS, ListingType: 'Chinese' },
        'LISTING_HAS_VARIATIONS',
        undefined,
      ],
      [
        'an auction without policy (format before policies)',
        { ListingType: 'Chinese', SellerProfiles: undefined },
        'LISTING_NOT_SUPPORTED',
        { reason: 'NOT_FIXED_PRICE' },
      ],
    ])('should refuse %s', async (_label, fields, code, details) => {
      // Given
      const listing = fields;

      // When
      const error = await refusalOf(listing);

      // Then
      expect(error.code).toBe(code);
      expect(error.details).toEqual(details);
    });
  });
});
