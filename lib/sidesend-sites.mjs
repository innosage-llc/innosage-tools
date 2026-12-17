export const SIDE_SEND_PRODUCTION_ORIGIN = 'https://innosage-tools.pages.dev';
export const SIDE_SEND_COMPANY_ORIGIN = 'https://innosage.co';
export const SIDE_SEND_STAGING_ORIGIN = 'https://staging.innosage-tools.pages.dev';
export const SIDE_SEND_STAGING_ALIAS = 'https://tools-staging.innosage.co';
export const SIDE_SEND_PAGE = '/tools/sidesend';

export function sideSendSite(origin) {
  if (origin === SIDE_SEND_PRODUCTION_ORIGIN) return 'production';
  if (origin === SIDE_SEND_STAGING_ORIGIN || origin === SIDE_SEND_STAGING_ALIAS) return 'staging';
  return null;
}

export function sideSendHome(origin) {
  const site = sideSendSite(origin);
  if (!site) return null;
  return (site === 'production' ? SIDE_SEND_PRODUCTION_ORIGIN : SIDE_SEND_STAGING_ORIGIN) + SIDE_SEND_PAGE;
}
