/** The provider's hosted pages: a Checkout session and the customer portal. */
export const HOSTED_CHECKOUT_HOST = "checkout.stripe.com";
export const HOSTED_PORTAL_HOST = "billing.stripe.com";

/**
 * Whether `value` is a plain HTTPS URL on the provider's own `hostname`: no credentials and no
 * port. Throws on a value that is not a URL at all.
 */
export function isHostedUrl(value: string, hostname: string): boolean {
  const url = new URL(value);
  const plainHttps = url.protocol === "https:" && !url.port;
  const noCredentials = !url.username && !url.password;
  return plainHttps && url.hostname === hostname && noCredentials;
}
