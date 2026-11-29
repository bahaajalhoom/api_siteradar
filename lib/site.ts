export function configuredSiteUrl(raw=process.env.APP_BASE_URL){
  const url=new URL(raw||(process.env.NODE_ENV==='production'?'https://siteradar.site':'http://127.0.0.1:3000'));
  if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw new Error('APP_BASE_URL must be the website origin, for example https://your-domain.com.');
  const local=['127.0.0.1','localhost','[::1]'].includes(url.hostname);
  if(!local&&url.protocol!=='https:')throw new Error('A public APP_BASE_URL must use HTTPS.');
  return {url:url.origin,public:!local};
}
