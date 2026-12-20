import type { Place } from "../types.js";

// The accuracy note written after a shared location, per locale: a template where {meters} is the accuracy in meters,
// with its own spacing and brackets (for example " (ភាពជាក់លាក់ប្រហែល {meters} ម៉ែត្រ)"). Locales without one use the
// built-in English or Chinese note.
export type AccuracyFormats = Record<string, string>;

function baseLocale(locale?: string): string {
  return locale?.toLowerCase().split(/[-_]/)[0] ?? "en";
}

// Formats a Google Maps query link for a shared coordinate pair.
export function mapLink(place: Pick<Place, "latitude" | "longitude">): string {
  return `https://www.google.com/maps?q=${place.latitude},${place.longitude}`;
}

// The accuracy note of a location in a locale ("" without an accuracy).
export function accuracyNote(accuracy: number | undefined, locale?: string, formats?: AccuracyFormats): string {
  if (accuracy === undefined || !Number.isFinite(accuracy)) return "";
  const meters = Math.round(accuracy);
  const format = locale === undefined ? undefined : formats?.[locale] ?? formats?.[baseLocale(locale)];
  if (format !== undefined) return format.replaceAll("{meters}", String(meters));
  if (baseLocale(locale) === "zh") return `（精度约 ${meters} 米）`;
  return ` (within ~${meters} m)`;
}

// Default formatStored implementation: appends an accuracy note and Google Maps link when a location is attached.
export function formatStoredLocation(content: string, place?: Place, locale = "en", formats?: AccuracyFormats): string {
  if (!place) return content;
  return `${content}${accuracyNote(place.accuracy, locale, formats)}\n${mapLink(place)}`;
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function storedSuffix(formats?: AccuracyFormats): RegExp {
  const notes = [" (within ~{meters} m)", "（精度约 {meters} 米）", ...Object.values(formats ?? {})]
    .map((format) => escapeRegex(format).replaceAll(escapeRegex("{meters}"), "\\d+"));
  return new RegExp(`(?:${notes.join("|")})?\\nhttps://www\\.google\\.com/maps\\?q=-?\\d+(?:\\.\\d+)?,-?\\d+(?:\\.\\d+)?$`);
}

const BUILTIN_SUFFIX = storedSuffix();

// Inverse of formatStoredLocation: strips the appended accuracy note and Google Maps link for model context.
export function stripStoredLocation(stored: string, formats?: AccuracyFormats): string {
  return stored.replace(formats ? storedSuffix(formats) : BUILTIN_SUFFIX, "");
}
