import { execFileSync } from 'node:child_process';

export const SUPPORTED_LOCALES = ['en', 'zh-CN'];

/** Map a raw locale tag (zh_CN.UTF-8, zh-Hans-CN, en-US, ...) to a supported locale. */
export function normalizeLocale(value) {
  const raw = String(value || '')
    .trim()
    .replace(/_/g, '-')
    .toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('zh')) return 'zh-CN';
  if (raw.startsWith('en')) return 'en';
  return '';
}

function macosPreferredLanguage() {
  try {
    const out = execFileSync('/usr/bin/defaults', ['read', '-g', 'AppleLanguages'], {
      encoding: 'utf8',
      timeout: 800,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const first = /"([^"]+)"/.exec(out)?.[1] || '';
    return first;
  } catch {
    return '';
  }
}

/**
 * Detect the prompt locale for hooks and feedback.
 * Priority: explicit AGY_INTERCOM_LOCALE > macOS preferred language >
 * LC_ALL / LC_MESSAGES / LANG > Node/OS default > English.
 * Unsupported languages fall back to English.
 */
export function detectLocale({ env = process.env, platform = process.platform, macLanguages } = {}) {
  const override = String(env.AGY_INTERCOM_LOCALE || '').trim();
  if (override && override.toLowerCase() !== 'auto') {
    const locale = normalizeLocale(override) || 'en';
    return { locale, source: 'env:AGY_INTERCOM_LOCALE' };
  }
  if (platform === 'darwin') {
    const candidates = macLanguages === undefined ? [macosPreferredLanguage()] : Array.isArray(macLanguages) ? macLanguages : [macLanguages];
    for (const candidate of candidates) {
      const locale = normalizeLocale(candidate);
      if (locale) return { locale, source: 'macos' };
    }
  }
  for (const key of ['LC_ALL', 'LC_MESSAGES', 'LANG']) {
    const locale = normalizeLocale(env[key]);
    if (locale) return { locale, source: `env:${key}` };
  }
  try {
    const intl = normalizeLocale(Intl.DateTimeFormat().resolvedOptions().locale);
    if (intl) return { locale: intl, source: 'intl' };
  } catch {
    // Intl can be unavailable in stripped-down runtimes.
  }
  return { locale: 'en', source: 'default' };
}
