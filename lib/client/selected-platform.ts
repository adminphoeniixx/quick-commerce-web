"use client";
// The platform chosen in the app (Blinkit, Instamart, …). One value, shared by the Seller data,
// Ads and Product catalog pages, the sidebar and the header, and remembered in this browser.
import { useSyncExternalStore } from "react";
import { PLATFORM_BY_SLUG } from "@/lib/platforms";

export const PLATFORM_KEY = "qcp-platform";
const OLD_SELLER_KEY = "qcp-seller-platform"; // used before the choice was shared
const DEFAULT = "blinkit";
const listeners = new Set<() => void>();

/** First saved value that is a known platform. */
export function pickPlatform(...saved: (string | null)[]): string {
  return saved.find((s): s is string => s != null && Object.hasOwn(PLATFORM_BY_SLUG, s)) ?? DEFAULT;
}

const read = () => pickPlatform(localStorage.getItem(PLATFORM_KEY), localStorage.getItem(OLD_SELLER_KEY));

function subscribe(notify: () => void) {
  listeners.add(notify);
  window.addEventListener("storage", notify); // changed in another tab
  return () => { listeners.delete(notify); window.removeEventListener("storage", notify); };
}

export function setSelectedPlatform(slug: string) {
  localStorage.setItem(PLATFORM_KEY, pickPlatform(slug));
  listeners.forEach((notify) => notify());
}

export const useSelectedPlatform = () => useSyncExternalStore(subscribe, read, () => DEFAULT);
