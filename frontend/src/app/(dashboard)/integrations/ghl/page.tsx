import {
  getGhlConnection,
  listGhlCalendars,
  listGhlSyncEvents,
  listGhlPipelines,
  listGhlCustomFields,
} from "@/app/actions/ghl";
import GhlConnectionCard from "./GhlConnectionCard";
import GhlSyncEventsTable from "./GhlSyncEventsTable";
import PipelineMapEditor from "./PipelineMapEditor";
import CustomFieldMapEditor from "./CustomFieldMapEditor";
import BulkImportPanel from "./BulkImportPanel";

export const dynamic = "force-dynamic";

export default async function GhlIntegrationPage() {
  let connection: any = null;
  let calendars: any[] = [];
  let events: any[] = [];
  let pipelines: any[] = [];
  let customFields: any[] = [];
  let error: string | null = null;
  try {
    const c = await getGhlConnection();
    connection = c.connection;
    if (connection) {
      const [cals, evs, pls, cfs] = await Promise.all([
        listGhlCalendars().catch(() => ({ items: [] })),
        listGhlSyncEvents().catch(() => ({ items: [] })),
        listGhlPipelines().catch(() => ({ items: [] })),
        listGhlCustomFields().catch(() => ({ items: [] })),
      ]);
      calendars = cals.items ?? [];
      events = evs.items ?? [];
      pipelines = pls.items ?? [];
      customFields = cfs.items ?? [];
    }
  } catch (err) {
    error = (err as Error).message;
  }
  const fm = (connection?.fieldMapJson ?? {}) as { defaultPipelineId?: string | null; stageMap?: Record<string, string>; reverseStageMap?: Record<string, string>; contactFields?: Record<string, string> };

  return (
    <div className="space-y-6 max-w-4xl">
      <div>
        <h1 className="text-2xl font-semibold">GoHighLevel</h1>
        <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-1">
          Sync contacts in from your GHL location, push every Callora call summary back as a contact note, and book real GHL calendar appointments mid-call.
        </p>
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-500/10 dark:text-red-400">{error}</div>
      )}

      <GhlConnectionCard initial={connection} calendars={calendars} />

      {connection && (
        <section>
          <h2 className="text-sm font-semibold mb-2">Pipeline & stage mapping</h2>
          <p className="text-xs text-zinc-500 mb-2">
            Map your Callora deal stages to a GHL pipeline so deal updates push back to GoHighLevel and incoming OpportunityUpdate webhooks land on the right Callora stage.
          </p>
          <PipelineMapEditor
            pipelines={pipelines}
            defaultPipelineId={fm.defaultPipelineId ?? null}
            stageMap={fm.stageMap ?? {}}
            reverseStageMap={fm.reverseStageMap ?? {}}
          />
        </section>
      )}

      {connection && (
        <section>
          <h2 className="text-sm font-semibold mb-2">Custom field mapping</h2>
          <p className="text-xs text-zinc-500 mb-2">
            Pick which Callora-derived value writes back to each GHL custom field. Pushed after every call (when something changes) and on demand.
          </p>
          <CustomFieldMapEditor ghlFields={customFields} initial={fm.contactFields ?? {}} />
        </section>
      )}

      {connection && (
        <section>
          <h2 className="text-sm font-semibold mb-2">Bulk historical import</h2>
          <p className="text-xs text-zinc-500 mb-2">
            Backfill all existing GHL contacts into Callora. Throttled to ~5 req/sec; clicking again continues from the cursor.
          </p>
          <BulkImportPanel />
        </section>
      )}

      {connection && (
        <section>
          <h2 className="text-sm font-semibold mb-2">Recent sync activity</h2>
          <GhlSyncEventsTable initial={events} />
        </section>
      )}
    </div>
  );
}
