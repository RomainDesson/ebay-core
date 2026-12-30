import { AppError } from '../../errors';

const HTML = /<(?:\/?[A-Za-z]|!)[^<>]*>/;
const EMAIL = /[^\s@<>()]+@[^\s@<>()]+\.[A-Za-z]{2,}/g;
const WEB_ADDRESS = /https?:\/\/|www\./i;

// All lowercase or all uppercase: "matin.De rien" is a missing space, not a domain.
const TLDS = 'fr|com|net|org|eu|be|ch|de|es|it|uk|io|co|shop|info';
const DOMAIN = new RegExp(
  `[\\p{L}\\p{N}]\\.(?:${TLDS}|${TLDS.toUpperCase()})(?![\\p{L}\\p{N}_-])`,
  'u',
);

/** MESSAGE_CONTENT_REJECTED, with the reasons only: the text is never copied into the error. */
export function assertAllowedContent(text: string): void {
  const withoutEmails = text.replace(EMAIL, ' ');
  const reasons = [
    ...(WEB_ADDRESS.test(withoutEmails) || DOMAIN.test(withoutEmails) ? ['LINK'] : []),
    ...(withoutEmails === text ? [] : ['EMAIL']),
    ...(HTML.test(text) ? ['HTML'] : []),
  ];
  if (reasons.length > 0) {
    throw new AppError(
      'MESSAGE_CONTENT_REJECTED',
      'The text must not contain a link, an e-mail address or HTML',
      { details: { reasons } },
    );
  }
}
