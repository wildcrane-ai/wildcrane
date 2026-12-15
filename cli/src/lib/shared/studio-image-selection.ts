import { studioLocale } from './studio-description.ts'

export const studioImageFields = ['cover', 'ogImage'] as const
export type StudioImageField = typeof studioImageFields[number]
export type StudioImage = { url: string; width: number; height: number }
export type StudioImageSet<T = StudioImage> = { default: T; localized?: Record<string, T> }
export type StudioImageFields<T = StudioImage> = Partial<Record<StudioImageField, StudioImageSet<T>>>

export function studioImageSet<T>(localized: Record<string, T>): StudioImageSet<T> {
  const tags = Object.keys(localized)
  const english = tags.filter(tag => tag.startsWith('en-')).sort()[0]
  return { default: localized.en ?? localized[english ?? tags[0]!]!, localized }
}

export function selectStudioImage<T>(set: StudioImageSet<T> | undefined, locale: string): T | undefined {
  if (!set) return undefined
  const tag = studioLocale(locale)
  return (tag ? set.localized?.[tag] ?? set.localized?.[tag.split('-')[0]!] : undefined) ?? set.default
}

export function mapStudioImageSets<T, U>(sets: StudioImageFields<T>, map: (image: T) => U): StudioImageFields<U> {
  const result: StudioImageFields<U> = {}
  for (const field of studioImageFields) {
    const set = sets[field]
    if (!set) continue
    result[field] = {
      default: map(set.default),
      ...(set.localized ? { localized: Object.fromEntries(Object.entries(set.localized).map(([tag, image]) => [tag, map(image)])) } : {}),
    }
  }
  return result
}
