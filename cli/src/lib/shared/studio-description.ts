export type StudioLocalizedText = string | Record<string, string>

export function studioLocale(tag?: string | null): string | undefined {
  if (!tag) return undefined
  try { return Intl.getCanonicalLocales(tag)[0] } catch { return undefined }
}

export function studioDescriptionFor(defaultText: string, translations?: Record<string, string>, locale?: string): string {
  if (!translations) return defaultText
  const texts = new Map(Object.entries(translations).map(([tag, text]) => [studioLocale(tag) ?? tag.toLowerCase(), text]))
  const exact = locale && studioLocale(locale)
  const englishVariant = [...texts.keys()].filter(tag => tag.startsWith('en-')).sort()[0]
  return (exact && (texts.get(exact) || texts.get(exact.split('-')[0]!)))
    || texts.get('en') || (englishVariant && texts.get(englishVariant)) || defaultText
}

export function studioLocalizedTextFor(value: StudioLocalizedText, locale?: string): string {
  if (typeof value === 'string') return value
  return studioDescriptionFor(Object.values(value)[0] ?? '', value, locale)
}
