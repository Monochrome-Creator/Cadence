import { useEffect, useState } from "react";
import Link from "next/link";
import { format } from "date-fns";
import { ChevronRight } from "lucide-react";
import { pendingChanges, readerLabel } from "@/lib/daily-focus";
import { withTimeout } from "@/store/cloud-sync";
import { useProdStore } from "@/store/use-prod-store";
import { getSupabaseClient } from "@/utils/supabase/client";

// Only mounted while Settings is open and the current account is synced.
function ReaderStatus() {
  const [status, setStatus] = useState("Checking…");
  useEffect(() => {
    let serial = 0;
    const check = async () => {
      const request = ++serial;
      try {
        const client = getSupabaseClient();
        if (!client) throw new Error("Cloud unavailable");
        const { data, error } = await withTimeout(client.rpc("astra_reader_status"), "Check reader");
        if (request === serial) setStatus(readerLabel(data, Date.now(), error?.code));
      } catch {
        if (request === serial) setStatus("Unavailable");
      }
    };
    void check();
    window.addEventListener("focus", check);
    return () => {
      serial++;
      window.removeEventListener("focus", check);
    };
  }, []);
  return <span role="status">{status}</span>;
}

export function SyncDetails({ onNavigate }: { onNavigate: () => void }) {
  const sync = useProdStore((state) => state.sync.status);
  const last = useProdStore((state) => state.lastSyncAt);
  const pending = useProdStore((state) =>
    pendingChanges(state.unsyncedTaskIds, state.unsyncedDeletedIds, state.unsyncedDeletedSubtaskIds),
  );
  return (
    <dl className="text-sm text-[var(--c-ink-3)] [&>div]:flex [&>div]:min-h-11 [&>div]:flex-wrap [&>div]:items-center [&>div]:justify-between [&>div]:gap-x-2 [&>div]:py-1 [&_dd]:ml-auto [&_dd]:text-right [&_dd]:font-medium [&_dd]:text-[var(--c-ink-2)]">
      <div>
        <dt>Last successful sync</dt>
        <dd>{last ? format(last, "d MMM, h:mm a") : "None this session"}</dd>
      </div>
      <div>
        <dt>Pending task changes</dt>
        <dd>{pending}</dd>
      </div>
      <div>
        <dt>
          <Link
            href="/settings/astra"
            onClick={onNavigate}
            className="inline-flex min-h-11 items-center gap-1 font-medium text-[var(--c-accent-strong)] hover:underline"
          >
            Astra’s last read <ChevronRight aria-hidden className="size-4" />
          </Link>
        </dt>
        <dd>{sync === "synced" ? <ReaderStatus /> : "Unavailable"}</dd>
      </div>
    </dl>
  );
}
