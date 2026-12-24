/** Closed list of the GraphQL documents the gateway may send; values only go through variables. */
export const GRAPHQL_OPERATIONS = Object.freeze({
  ValidateListing: `mutation ValidateListing($input: CreateListingInput!) {
  createListing(input: $input) {
    __typename
    ... on CreateListingValidationSuccess {
      listing { listingId }
      listingFees {
        listingFeeType
        feeAmount { value currency }
        promotionalDiscount { value currency }
      }
      warnings { ...WarningFields }
    }
    ... on CreateListingValidationError {
      errorCode
      errorMessage
      violations {
        violationCode
        violationDescription
        inputPath
        additionalInformation { name value }
      }
      warnings { ...WarningFields }
    }
    ... on CreateListingSuccess {
      listing { listingId }
    }
  }
}
fragment WarningFields on ListingWarning {
  warningCode
  warningMessage
  additionalInformation { name value }
  ... on ListingValidationWarning { inputPath }
}`,
} as const);
