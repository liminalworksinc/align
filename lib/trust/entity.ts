// Who publishes Align's trust documents, for the app's own lines on /trust: a bracketed name there is shown as its value,
// an email address as a mailto link. The documents in docs/trust and SECURITY.md name the same company and address in
// plain text, since people read them on GitHub too, and scripts/test-v2.mjs checks that they agree. The founder approved
// the legal entity with no postal address line, and one public company address for both privacy and security contact;
// counsel reviews after publishing.

export const TRUST_FILL: Record<string, string> = {
  "[LEGAL ENTITY]": "Liminal Works, Inc.",
  "[PRIVACY CONTACT EMAIL]": "ops@theliminalspace.io",
  "[SECURITY CONTACT EMAIL]": "ops@theliminalspace.io",
};
