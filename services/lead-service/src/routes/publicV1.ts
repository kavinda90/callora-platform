/**
 * Public API v1 — read-only paginated endpoints for external developers /
 * integrations (Wave 5 Agent 5C — ported from monolith `backend/src/routes/publicV1.ts`).
 *
 *   GET /api/v1/contacts
 *   GET /api/v1/leads
 *   GET /api/v1/deals
 *
 * Auth: Bearer <publicApiKey>  OR  Bearer <tenant JWT>. The `requireApiOrJwt`
 * middleware tries the API-key path first, falls through to JWT, and meters
 * exactly one API_CALL against the org's plan quota in either case.
 *
 * Field selection is conservative: we never leak org-internal columns
 * (e.g. notes, internal status flags) — only stable public fields.
 */
import express, { Request, Response } from "express";
import { pageQuery, prisma, readPage } from "@callora/shared";
import { authenticate, AuthRequest } from "../middleware/requireAuth.js";
import { requireApiOrJwt } from "../middleware/apiKeyAuth.js";

const router = express.Router();

router.use(requireApiOrJwt(authenticate));

router.get("/contacts", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { limit, cursor } = pageQuery(req.query);
  res.json(await readPage(prisma.contact, {
    scope: { organizationId },
    cursor,
    limit,
    select: {
      id: true,
      businessName: true,
      phone: true,
      email: true,
      address: true,
      tags: true,
      createdAt: true,
      updatedAt: true,
    },
  }));
});

router.get("/leads", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { limit, cursor } = pageQuery(req.query);
  res.json(await readPage(prisma.lead, {
    scope: { organizationId },
    cursor,
    limit,
    select: {
      id: true,
      businessName: true,
      phone: true,
      address: true,
      status: true,
      interestScore: true,
      campaignId: true,
      createdAt: true,
      updatedAt: true,
    },
  }));
});

router.get("/deals", async (req: Request, res: Response) => {
  const { organizationId } = (req as AuthRequest).user!;
  const { limit, cursor } = pageQuery(req.query);
  res.json(await readPage(prisma.deal, {
    scope: { organizationId },
    cursor,
    limit,
    select: {
      id: true,
      title: true,
      stage: true,
      value: true,
      probability: true,
      contactId: true,
      closeDate: true,
      createdAt: true,
      updatedAt: true,
    },
  }));
});

export default router;
