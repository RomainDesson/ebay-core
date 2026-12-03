const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Escapes text for HTML element content and quoted attributes. */
const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);

/** Minimal standalone page shown in the seller's browser (OAuth callback). Text is escaped. */
export const renderHtmlPage = ({ title, message }: { title: string; message: string }): string =>
  `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>
<body>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p>
</body>
</html>
`;

/** Marks a response whose errors must be rendered as an HTML page instead of JSON. */
export const HTML_ERRORS = 'htmlErrors';
