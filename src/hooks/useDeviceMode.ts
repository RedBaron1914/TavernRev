import { useEffect, useState } from "react";

export const isMobilePlatform =
  typeof navigator !== "undefined" && /Android|iPhone|iPad/i.test(navigator.userAgent);

const TOUCH_QUERY = "(hover: none), (pointer: coarse)";
const COMPACT_QUERY = "(max-width: 767px)";

function getMatches(query: string): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(query).matches;
}

export function useDeviceMode() {
  const [isTouchInput, setIsTouchInput] = useState<boolean>(
    () => isMobilePlatform || getMatches(TOUCH_QUERY)
  );
  const [isCompactViewport, setIsCompactViewport] = useState<boolean>(
    () => isMobilePlatform || getMatches(COMPACT_QUERY)
  );

  useEffect(() => {
    if (isMobilePlatform || typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }

    const touchMq = window.matchMedia(TOUCH_QUERY);
    const compactMq = window.matchMedia(COMPACT_QUERY);

    const handleTouchChange = (e: MediaQueryListEvent) => setIsTouchInput(e.matches);
    const handleCompactChange = (e: MediaQueryListEvent) => setIsCompactViewport(e.matches);

    setIsTouchInput(touchMq.matches);
    setIsCompactViewport(compactMq.matches);

    touchMq.addEventListener("change", handleTouchChange);
    compactMq.addEventListener("change", handleCompactChange);

    return () => {
      touchMq.removeEventListener("change", handleTouchChange);
      compactMq.removeEventListener("change", handleCompactChange);
    };
  }, []);

  return {
    isMobilePlatform,
    isTouchInput,
    isCompactViewport,
  };
}
