import {AsyncLocalStorage} from 'node:async_hooks';

const language = new AsyncLocalStorage();
const preference = 'nomade_ui_language';

export function withUiLanguage(req, callback, fallback = 'en') {
  const cookie = (req.headers.cookie ?? '').split(';').map(value => value.trim());
  return language.run(cookie.includes(preference + '=fr') ? 'fr' : cookie.includes(preference + '=en') ? 'en' : fallback, callback);
}

export const uiLanguage = () => language.getStore() ?? 'en';
export const uiText = (english, french) => uiLanguage() === 'fr' ? french : english;
export const uiLanguageRequest = (req) => req.method === 'GET' ? /^\/admin\?lang=(en|fr)$/.exec(req.url)?.[1] : undefined;
export const renderInUiLanguage = (value, callback) => language.run(value, callback);

export function uiLanguageCookie(value, secure) {
  if (value !== 'en' && value !== 'fr') throw Error('Unsupported UI language');
  return preference + '=' + value + '; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly' + (secure ? '; Secure' : '');
}
