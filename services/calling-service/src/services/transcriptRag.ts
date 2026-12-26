/**
 * Wave F4 — Transcript embeddings + RAG retrieval.
 *
 * Pipeline:
 *   1. callCompletedWorker (or our own queue tick) calls indexCallTranscript
 *      after a call ends + outcome is known.
 *   2. We chunk the transcript ~1200 chars (overlap 200), embed each chunk
 *      with Gemini text-embedding-004 (768-dim), and INSERT into
 *      CallEmbedding via raw SQL (Prisma can't write vector columns).
 *   3. Mid-call, the AI tool `find_similar_calls(query, outcome)` embeds
 *      the query string and runs a KNN cosine search filtered by org +
 *      outcome bucket. Returns the top-5 chunks + metadata.
 *
 * Every embedding is checked against the organisation's limits first and counted
 * after (CAL-174).
 *
 * Outcome bucket is derived once at index time (not per query) from the
 * Lead/Deal status snapshot — keeps the hot retrieval path index-only.
 */

import { GoogleGenerativeAI, type GenerativeModel } from "@google/generative-ai";
import {
  prisma,
  logger,
  reserveGemini,
  geminiTokens,
  refusalAnswer,
  type GeminiBudget,
} from "@callora/shared";
import { getServiceSecret } from "../config.js";
import { describeVendorError } from "../lib/vendorError.js";
import { TRANSCRIPT_SEARCH_ENABLED } from "../lib/transcriptSearch.js";

const EMBED_MODEL = "text-embedding-004";
const CHUNK_SIZE = 1200;
const CHUNK_OVERLAP = 200;
const TOP_K = 5;
// A prospect is waiting on the line. Under 2 seconds, to leave room for the caller's own queries.
const LIVE_CHECK_MS = 1_000;
const LIVE_SEARCH_MS = 1_800;

// Built per call: getServiceSecret caches the key for 60 seconds, so a rotation takes effect (CAL-073).
async function getEmbedder(): Promise<GenerativeModel> {
  const key = await getServiceSecret("GEMINI_API_KEY");
  return new GoogleGenerativeAI(key).getGenerativeModel({ model: EMBED_MODEL });
}

function errorCode(err: unknown): unknown {
  return refusalAnswer(err)?.error ?? (err as { code?: unknown } | null)?.code;
}

async function embedOne(budget: GeminiBudget, organizationId: string, text: string): Promise<number[] | null> {
  try {
    const model = await getEmbedder();
    await budget.next();
    const r = await model.embedContent(text);
    await budget.record(geminiTokens(r, text));
    return r.embedding?.values ?? null;
  } catch (err) {
    logger.warn({ organizationId, err: describeVendorError(err) }, "[transcriptRag] embed failed");
    return null;
  }
}

function chunk(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    out.push(text.slice(i, i + CHUNK_SIZE));
    i += CHUNK_SIZE - CHUNK_OVERLAP;
  }
  return out;
}

function vectorLiteral(v: number[]): string {
  return `[${v.join(",")}]`;
}

async function deriveOutcomeBucket(callLogId: string): Promise<"WON" | "LOST" | "OPEN" | "UNKNOWN"> {
  const call = await prisma.callLog.findUnique({
    where: { id: callLogId },
    include: {
      lead: {
        include: {
          contact: { include: { deals: { orderBy: { updatedAt: "desc" }, take: 1 } } },
        },
      },
    },
  });
  if (!call) return "UNKNOWN";
  const stage = call.lead?.contact?.deals?.[0]?.stage;
  if (stage === "WON") return "WON";
  if (stage === "LOST") return "LOST";
  if (call.lead?.status === "QUALIFIED") return "OPEN";
  if (call.lead?.status === "DISQUALIFIED") return "LOST";
  return "UNKNOWN";
}

/**
 * Embeds a call once; `again` replaces what is there. Only then is a refused
 * check thrown, because someone is waiting for the answer.
 */
export async function indexCallTranscript(
  callLogId: string,
  { again = false }: { again?: boolean } = {}
): Promise<{ chunks: number }> {
  if (!TRANSCRIPT_SEARCH_ENABLED) return { chunks: 0 };
  const call = await prisma.callLog.findUnique({
    where: { id: callLogId },
    include: { lead: { select: { id: true, organizationId: true } } },
  });
  if (!call?.transcript || !call.lead) return { chunks: 0 };

  const orgId = call.lead.organizationId;
  const leadId = call.lead.id;
  // Vapi may report the same call more than once.
  if (!again) {
    const indexed = await prisma.callEmbedding.findFirst({
      where: { callLogId, organizationId: orgId },
      select: { id: true },
    });
    if (indexed) return { chunks: 0 };
  }
  const outcome = await deriveOutcomeBucket(callLogId);
  const pieces = chunk(call.transcript).slice(0, 25); // cap per-call rows

  let budget: GeminiBudget;
  try {
    budget = await reserveGemini(orgId, { requests: pieces.length });
  } catch (err) {
    if (again) throw err;
    logger.warn({ organizationId: orgId, code: errorCode(err) }, "[transcriptRag] call not indexed");
    return { chunks: 0 };
  }

  // All pieces or none: a half-indexed call would count as done.
  const vectors: string[] = [];
  for (const piece of pieces) {
    const v = await embedOne(budget, orgId, piece);
    if (!v) return { chunks: 0 };
    vectors.push(vectorLiteral(v));
  }

  try {
    await prisma.$transaction(async (tx: Pick<typeof prisma, "callEmbedding" | "$executeRawUnsafe">) => {
      await tx.callEmbedding.deleteMany({ where: { callLogId, organizationId: orgId } });
      for (let i = 0; i < pieces.length; i++) {
        await tx.$executeRawUnsafe(
          `INSERT INTO "CallEmbedding"
             ("id","organizationId","callLogId","leadId","chunkIndex","content","outcome","embedding")
           VALUES ($1,$2,$3,$4,$5,$6,$7::"CallOutcomeBucket",$8::vector)`,
          `ce_${callLogId}_${i}`, orgId, callLogId, leadId, i, pieces[i], outcome, vectors[i],
        );
      }
    });
  } catch (err) {
    // Prisma's message can quote the row, which holds the transcript.
    logger.warn({ organizationId: orgId, code: errorCode(err) }, "[transcriptRag] insert failed");
    return { chunks: 0 };
  }
  return { chunks: pieces.length };
}

export interface SimilarCallHit {
  callLogId: string;
  leadId: string | null;
  chunkIndex: number;
  content: string;
  outcome: string;
  distance: number;
  createdAt: Date;
}

interface SearchArgs {
  organizationId: string;
  query: string;
  outcome?: "WON" | "LOST" | "OPEN" | "UNKNOWN" | null;
  topK?: number;
}

/** The search for the page: throws when the check refuses or fails. */
export async function searchTranscripts(
  args: SearchArgs,
  { checkTimeoutMs }: { checkTimeoutMs?: number } = {}
): Promise<SimilarCallHit[]> {
  if (!TRANSCRIPT_SEARCH_ENABLED) return [];
  const budget = await reserveGemini(args.organizationId, { timeoutMs: checkTimeoutMs });
  const v = await embedOne(budget, args.organizationId, args.query);
  if (!v) return [];
  const k = Math.max(1, Math.min(args.topK ?? TOP_K, 20));
  const lit = vectorLiteral(v);

  const rows = args.outcome
    ? await prisma.$queryRawUnsafe<SimilarCallHit[]>(
        `SELECT "callLogId","leadId","chunkIndex","content","outcome",
                ("embedding" <=> $1::vector) AS distance, "createdAt"
           FROM "CallEmbedding"
          WHERE "organizationId" = $2
            AND "outcome" = $3::"CallOutcomeBucket"
            AND "embedding" IS NOT NULL
          ORDER BY "embedding" <=> $1::vector
          LIMIT ${k}`,
        lit, args.organizationId, args.outcome,
      )
    : await prisma.$queryRawUnsafe<SimilarCallHit[]>(
        `SELECT "callLogId","leadId","chunkIndex","content","outcome",
                ("embedding" <=> $1::vector) AS distance, "createdAt"
           FROM "CallEmbedding"
          WHERE "organizationId" = $2
            AND "embedding" IS NOT NULL
          ORDER BY "embedding" <=> $1::vector
          LIMIT ${k}`,
        lit, args.organizationId,
      );
  return rows;
}

/**
 * The search during a live call: never throws, and answers with nothing when it
 * is refused, fails or takes too long. A request already sent is left to finish,
 * so that its tokens are still recorded.
 */
export async function findSimilarChunks(args: SearchArgs): Promise<SimilarCallHit[]> {
  const { organizationId } = args;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<SimilarCallHit[]>((resolve) => {
    timer = setTimeout(() => {
      logger.warn({ organizationId, code: "timeout" }, "[transcriptRag] search abandoned");
      resolve([]);
    }, LIVE_SEARCH_MS);
  });
  const search = searchTranscripts(args, { checkTimeoutMs: LIVE_CHECK_MS }).catch((err: unknown) => {
    logger.warn({ organizationId, code: errorCode(err) }, "[transcriptRag] search failed");
    return [];
  });
  try {
    return await Promise.race([search, late]);
  } finally {
    clearTimeout(timer);
  }
}
