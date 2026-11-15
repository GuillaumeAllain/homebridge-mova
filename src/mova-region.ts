export interface MovaCloudOptions {
  region?: unknown;
  country?: unknown;
}

export function resolveMovaRegion(options: MovaCloudOptions = {}) {
  const region = typeof options.region === 'string'
    ? options.region.trim().toLowerCase() || 'eu'
    : 'eu';
  if (region !== 'eu' && region !== 'us') {
    throw new Error('Unsupported MOVA cloud region. Choose Europe or North America.');
  }
  const country = typeof options.country === 'string'
    ? options.country.trim().toUpperCase() || (region === 'us' ? 'US' : 'DE')
    : region === 'us' ? 'US' : 'DE';
  if (!/^[A-Z]{2}$/.test(country)) {
    throw new Error('Enter a two-letter MOVA account country code, such as CA, US or DE.');
  }
  return {
    region,
    country,
    language: 'en',
    domain: region === 'us'
      ? 'us.iot.mova-tech.com:13267'
      : 'eu.iot.mova-tech.com:13267',
  };
}
