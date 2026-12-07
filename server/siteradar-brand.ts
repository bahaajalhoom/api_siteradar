// Same SiteRadar mark as the public frontend app/icon.svg.
export const siteRadarLogo = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="14" fill="#153d2a"/><g stroke="#d7eeb0" stroke-width="4" fill="none"><path d="M25 16H16V25M39 16H48V25M16 39V48H25M48 39V48H39"/><circle cx="32" cy="32" r="11"/></g><circle cx="32" cy="32" r="4" fill="#bedf87"/></svg>';
export const iconPath = "/favicon.svg";
export function siteRadarIcons(issuer: string) {
  return [{src:issuer + iconPath,mimeType:"image/svg+xml",sizes:["any"]}];
}
