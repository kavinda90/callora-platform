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
 * Outcome bucket is derived once at index time (not per query) from the
 * Lead/Deal status snapshot — keeps the hot retrieval path index-only.
 */

import { GoogleGenerativeAI, type GenerativeModel } from "@google/generative-ai";
import { prisma, logger } from "@callora/shared";
import { getServiceSecret } from "../config.js";
import { describeVendorError } from "../lib/vendorError.js";

const EMBED_MODEL = "text-embedding-004";
const CHUNK_SIZE = 1200;
const CHUNK_OVERLAP = 200;
const TOP_K = 5;

// Built per call: getServiceSecret caches the key for 60 seconds, so a rotation takes effect (CAL-073).
async function getEmbedder(): Promise<GenerativeModel> {
  const key = await getServiceSecret("GEMINI_API_KEY");
  return new GoogleGenerativeAI(key).getGenerativeModel({ model: EMBED_MODEL });
}

async function embedOne(text: string): Promise<number[] | null> {
  try {
    const model = await getEmbedder();
    const r = await model.embedContent(text);
    return r.embedding?.values ?? null;
  } catch (err) {
    logger.warn({ err: describeVendorError(err) }, "[transcriptRag] embed failed");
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

export async function indexCallTranscript(callLogId: string): Promise<{ chunks: number }> {
  const call = await prisma.callLog.findUnique({
    where: { id: callLogId },
    include: { lead: { select: { id: true, organizationId: true } } },
  });
  if (!call?.transcript || !call.lead) return { chunks: 0 };

  const orgId = call.lead.organizationId;
  const leadId = call.lead.id;
  const outcome = await deriveOutcomeBucket(callLogId);
  const pieces = chunk(call.transcript).slice(0, 25); // cap per-call rows

  // Wipe any prior embeddings for this call (idempotent re-index).
  await prisma.callEmbedding.deleteMany({ where: { callLogId } });

  let written = 0;
  for (let i = 0; i < pieces.length; i++) {
    const v = await embedOne(pieces[i]);
    if (!v) continue;
    const id = `ce_${callLogId}_${i}`;
    try {
      await prisma.$executeRawUnsafe(
        `INSERT INTO "CallEmbedding"
           ("id","organizationId","callLogId","leadId","chunkIndex","content","outcome","embedding")
         VALUES ($1,$2,$3,$4,$5,$6,$7::"CallOutcomeBucket",$8::vector)`,
        id, orgId, callLogId, leadId, i, pieces[i], outcome, vectorLiteral(v),
      );
      written++;
    } catch (err) {
      logger.warn({ err: (err as Error).message, callLogId, i }, "[transcriptRag] insert failed");
    }
  }
  return { chunks: written };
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

export async function findSimilarChunks(args: {
  organizationId: string;
  query: string;
  outcome?: "WON" | "LOST" | "OPEN" | "UNKNOWN" | null;
  topK?: number;
}): Promise<SimilarCallHit[]> {
  const v = await embedOne(args.query);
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
