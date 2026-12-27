"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import toast from "react-hot-toast";

export function CampaignRefresher({ status, seconds = 15 }: { status: string; seconds?: number }) {
  const router = useRouter();

  useEffect(() => {
    if (status !== "RUNNING" && status !== "SCRAPING" && status !== "CALLING") return;

    // No polling while the tab is hidden; catch up once when it is shown again.
    let interval: ReturnType<typeof setInterval> | undefined;
    const start = () => {
      // One refresh is about seven API calls, of the 120 a user gets each minute.
      interval = setInterval(() => router.refresh(), seconds * 1000);
    };
    const onVisibilityChange = () => {
      clearInterval(interval);
      if (document.hidden) return;
      router.refresh();
      start();
    };

    if (!document.hidden) start();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [status, router, seconds]);

  // Only when it ends while the page is open, not on a visit to a finished campaign.
  const previous = useRef(status);
  useEffect(() => {
    if (status === "COMPLETED" && previous.current !== "COMPLETED") toast.success("Campaign complete!");
    previous.current = status;
  }, [status]);

  if (status === "RUNNING" || status === "SCRAPING" || status === "CALLING") {
    return (
      <div className="flex items-center gap-2 text-red-400 text-xs">
        <span className="w-1.5 h-1.5 rounded-full bg-red-300 animate-pulse" />
        Live — refreshing every {seconds}s
      </div>
    );
  }

  return null;
}
