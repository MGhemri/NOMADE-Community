import {createHash,timingSafeEqual} from 'node:crypto';
// Deliberately narrower than the public RFC 7662 endpoint. Only opaque,
// unconstrained AccessToken models from this provider and one registered
// resource client. Never accept a claim from the caller as token evidence.
export function makeInternalIntrospector({provider,clientId,clientSecret,resource,account,allowedPolicy,extraResources=[]}){
 const audiences=new Set([resource,...extraResources]);
 if(typeof provider?.AccessToken?.find!=='function'||typeof provider?.Grant?.find!=='function'||typeof provider?.Client?.find!=='function'||typeof allowedPolicy!=='function'||typeof clientId!=='string'||typeof clientSecret!=='string')throw Error('Invalid internal introspector');
 const expected=Buffer.from('Basic '+Buffer.from(clientId+':'+clientSecret).toString('base64'));
 return async ({authorization,token})=>{
  if(typeof authorization!=='string')throw Error('Introspection authentication rejected');
  const actual=Buffer.from(authorization);
  if(actual.length!==expected.length||!timingSafeEqual(actual,expected))throw Error('Introspection authentication rejected');
  const inactive={active:false};
  if(typeof token!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(token))return inactive;
  const [client,t]=await Promise.all([provider.Client.find(clientId),provider.AccessToken.find(token)]);
  if(!client||client.clientId!==clientId||!t||t.kind!=='AccessToken'||t.isValid!==true||typeof t.isSenderConstrained!=='function'||t.isSenderConstrained()||t.tokenType!=='Bearer'||!t.grantId||t.accountId!==account||!audiences.has(t.aud))return inactive;
  const grant=await provider.Grant.find(t.grantId,{ignoreExpiration:true});
  if(!grant||grant.isExpired!==false||grant.clientId!==t.clientId||grant.accountId!==t.accountId)return inactive;
  if(await allowedPolicy(undefined,client,t)!==true)return inactive;
  const agent=await provider.Client.find(t.clientId);
  if(!agent||agent.subjectType!=='public')return inactive;
  if(!Number.isSafeInteger(t.exp)||t.exp<=Math.floor(Date.now()/1000)||typeof t.scope!=='string')return inactive;
  return {active:true,sub:t.accountId,client_id:t.clientId,aud:t.aud,scope:t.scope,exp:t.exp,iss:provider.issuer,token_type:'Bearer',grant_ref:createHash('sha256').update(t.grantId).digest('hex')};
 };
}
