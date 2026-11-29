import { useEffect, useRef, useState } from "react";

// LegendList reports ready, and shows its rows, while rows measured during its initial scroll can
// still leave it hundreds of points short of the end; isAtEnd stays true through that.
export function useThreadFeedLanding(feedThreadKey: string, hasRows: boolean) {
  const [landedListKey, setLandedListKey] = useState<string | null>(null);
  const fallback = useRef<ReturnType<typeof setTimeout> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the landing fallback timer when the feed unmounts
  useEffect(
    () => () => {
      if (fallback.current !== null) clearTimeout(fallback.current);
    },
    [],
  );

  return {
    settling: hasRows && landedListKey !== feedThreadKey,
    land: () => setLandedListKey(feedThreadKey),
    // Never leave the feed hidden if end following stalls short of the end.
    armFallback: () => {
      if (fallback.current !== null) clearTimeout(fallback.current);
      fallback.current = setTimeout(() => setLandedListKey(feedThreadKey), 1000);
    },
  };
}
