import type { Place } from "../types.js";

function baseLocale(locale?: string): string {
  return locale?.toLowerCase().split(/[-_]/)[0] ?? "en";
}

// Formats a Google Maps query link for a shared coordinate pair.
export function mapLink(place: Pick<Place, "latitude" | "longitude">): string {
  return `https://www.google.com/maps?q=${place.latitude},${place.longitude}`;
}

function accuracyLabel(accuracy: number | undefined, locale?: string): string {
  if (accuracy === undefined || !Number.isFinite(accuracy)) return "";
  const meters = Math.round(accuracy);
  if (baseLocale(locale) === "zh") return `（精度约 ${meters} 米）`;
  return ` (within ~${meters} m)`;
}

// Default formatStored implementation: appends an accuracy note and Google Maps link when a location is attached.
export function formatStoredLocation(content: string, place?: Place, locale = "en"): string {
  if (!place) return content;
  return `${content}${accuracyLabel(place.accuracy, locale)}\n${mapLink(place)}`;
}

const STORED_LOCATION_SUFFIX =
  /(?: \(within ~\d+ m\)|（精度约 \d+ 米）)?\nhttps:\/\/www\.google\.com\/maps\?q=-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?$/;

// Inverse of formatStoredLocation: strips the appended accuracy note and Google Maps link for model context.
export function stripStoredLocation(stored: string): string {
  return stored.replace(STORED_LOCATION_SUFFIX, "");
}
