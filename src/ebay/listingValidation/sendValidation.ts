import type { Amount, ListingValidation } from '../../contract';
import { AppError } from '../../errors';
import { decimalAmount, type EbayApiClient, required } from '../ebayApi';
import { callGraphql } from '../ebayGraphql';
import type { buildCreateListingInput } from '.';

type ValidationIssue = ListingValidation['errors'][number];

type GraphqlAmount = { value?: string | number; currency?: string } | null;

type GraphqlFee = {
  listingFeeType?: string | null;
  feeAmount?: GraphqlAmount;
  promotionalDiscount?: GraphqlAmount;
};

type GraphqlIssue = {
  inputPath?: string[] | null;
  additionalInformation?: ValidationIssue['parameters'] | null;
};

type GraphqlViolation = GraphqlIssue & {
  violationCode?: string;
  violationDescription?: string;
};

type GraphqlWarning = GraphqlIssue & { warningCode?: string; warningMessage?: string };

/** Union of the three answers of eBay, told apart by `__typename`. */
type CreateListingAnswer = {
  __typename?: string;
  listing?: { listingId?: unknown } | null;
  listingFees?: GraphqlFee[] | null;
  errorCode?: string;
  errorMessage?: string | null;
  violations?: GraphqlViolation[] | null;
  warnings?: GraphqlWarning[] | null;
};

const NO_REASON = 'eBay refused the listing without giving a reason';

/** GraphQL sends null for an absent list. */
const listOf = <T>(list: T[] | null | undefined): T[] => list ?? [];

const answerOf = (data: Record<string, unknown>): CreateListingAnswer => Object(data.createListing);

/** Alert: eBay says a listing exists although only a validation was asked. */
const assertNothingCreated = (data: Record<string, unknown>): void => {
  const { __typename, listing } = answerOf(data);
  // Digits only: logged and returned, it never carries any text of eBay.
  const listingId = String(JSON.stringify(Object(listing).listingId)).replace(/\D/g, '');
  // A validation announces listing 0.
  if (__typename !== 'CreateListingSuccess' && Number(listingId) === 0) return;
  throw new AppError(
    'LISTING_UNEXPECTEDLY_CREATED',
    'eBay reports a created listing although only a validation was requested',
    { details: { listingId } },
  );
};

const issueOf = (
  code: string | undefined,
  message: string | undefined,
  { inputPath, additionalInformation }: GraphqlIssue,
): ValidationIssue => ({
  code: required(code, 'validation issue code'),
  message: required(message, 'validation issue message'),
  fields: listOf(inputPath),
  parameters: listOf(additionalInformation).map(({ name, value }) => ({ name, value })),
});

/** Value as a string or a JSON number; null when absent or unreadable: an estimate never costs the verdict. */
const amountOf = (amount: GraphqlAmount | undefined): Amount | null => {
  const { value, currency }: NonNullable<GraphqlAmount> = Object(amount);
  try {
    return {
      amount: decimalAmount(String(value), 'fee amount'),
      currency: required(currency, 'fee currency'),
    };
  } catch {
    return null;
  }
};

/** Sends one validation request (call it with `write: true`: never replayed) and reads the verdict. */
export async function sendValidation(
  client: EbayApiClient,
  input: ReturnType<typeof buildCreateListingInput>['input'],
): Promise<Omit<ListingValidation, 'omitted'>> {
  const data = await callGraphql(client, 'ValidateListing', { input }, assertNothingCreated);
  const answer = answerOf(data);
  const warnings = listOf(answer.warnings).map((warning) =>
    issueOf(warning.warningCode, warning.warningMessage, warning),
  );
  if (answer.__typename === 'CreateListingValidationSuccess') {
    const fees = listOf(answer.listingFees).map((fee) => ({
      type: fee.listingFeeType ?? null,
      amount: amountOf(fee.feeAmount),
      discount: amountOf(fee.promotionalDiscount),
    }));
    return { valid: true, errors: [], warnings, fees };
  }
  // Any other answer than a refusal has no error code: unreadable, never a verdict.
  const code = required(answer.errorCode, 'validation verdict');
  const errors = listOf(answer.violations).map((violation) =>
    issueOf(violation.violationCode, violation.violationDescription, violation),
  );
  if (errors.length === 0) {
    errors.push(issueOf(code, answer.errorMessage || NO_REASON, {}));
  }
  return { valid: false, errors, warnings, fees: [] };
}
