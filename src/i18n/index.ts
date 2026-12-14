import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import zhCN from './locales/zh-CN';
import en from './locales/en';
import ja from './locales/ja';

export const availableLanguages = ['zh-CN', 'en', 'ja'];

/** 按系统/浏览器语言列表选择界面语言：中文→zh-CN，日文→ja，其余回退英文 en */
export function detectSystemLanguage(languages?: readonly string[]): string {
  const candidates = languages ?? (
    typeof navigator !== 'undefined'
      ? (navigator.languages?.length ? navigator.languages : navigator.language ? [navigator.language] : [])
      : []
  );
  for (const raw of candidates) {
    const code = raw.toLowerCase();
    if (code.startsWith('zh')) return 'zh-CN';
    if (code.startsWith('ja')) return 'ja';
    if (code.startsWith('en')) return 'en';
  }
  return 'en';
}

/** 优先沿用用户手动保存的语言，否则按系统语言自动选择 */
export function resolveInitialLanguage(saved?: string | null, languages?: readonly string[]): string {
  if (saved && availableLanguages.includes(saved)) return saved;
  return detectSystemLanguage(languages);
}

function syncDocumentLang(lang: string) {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = lang;
  }
}

function readSavedLanguage(): string | null {
  try {
    return typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function'
      ? localStorage.getItem('app_language')
      : null;
  } catch {
    return null;
  }
}

const initialLang = resolveInitialLanguage(readSavedLanguage());

i18n
  .use(initReactI18next)
  .init({
    resources: {
      'zh-CN': { translation: zhCN },
      en: { translation: en },
      ja: { translation: ja },
    },
    lng: initialLang,
    fallbackLng: 'en',
    interpolation: {
      escapeValue: false, // React 已自动转义
    },
  });

syncDocumentLang(initialLang);

export default i18n;

export function changeLanguage(lang: string) {
  i18n.changeLanguage(lang);
  syncDocumentLang(lang);
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem('app_language', lang);
  }
}
