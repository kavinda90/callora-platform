// Admin-managed platform secrets. Read/write encrypted PlatformSecret rows.
// Only keys in SECRET_CATALOG can be written, by a super-admin. GET never
// returns any part of a key, masked or not (CLAUDE.md rule 2, CAL-075). Only
// `cleartext` entries (IDs and settings) have a value, for super-admins.

import express, { Request, Response } from "express";
import { z } from "zod";
import {
  prisma,
  encryptSecret,
  decryptSecret,
  clearSecretsCache,
  describeVendorError,
} from "@callora/shared";
import {
  authenticatePlatform,
  requireSuperAdmin,
  PlatformAuthRequest,
} from "../middleware/platformAuth.js";
import { writeAuditOrThrow } from "../lib/audit.js";
import { SECRET_CATALOG, isManagedSecret, getSecretMeta } from "../lib/secretCatalog.js";

const router = express.Router();
router.use(authenticatePlatform);

// GET /api/platform/secrets — the catalog, with an isSet flag.
router.get("/", async (req: Request, res: Response) => {
  const isSuperAdmin = (req as PlatformAuthRequest).platformUser?.isSuperAdmin === true;
  const rows = await prisma.platformSecret.findMany();
  const byKey = new Map<string, any>(rows.map((r: any) => [r.key, r]));

  const items = SECRET_CATALOG.map((meta) => {
    const row: any = byKey.get(meta.key);
    let preview: string | null = null;
    let isSet = false;
    if (row) {
      isSet = true;
      try {
        // Decrypted even when it is not shown, so a value that can't be read is reported.
        const value = decryptSecret(row.valueEncrypted);
        if (meta.cleartext && isSuperAdmin) preview = value;
      } catch {
        preview = "DECRYPT_ERROR";
      }
    }
    return {
      key: meta.key,
      group: meta.group,
      label: meta.label,
      description: meta.description,
      required: meta.required,
      cleartext: meta.cleartext ?? false,
      isSet,
      preview,
      updatedAt: row?.updatedAt ?? null,
      updatedBy: row?.updatedBy ?? null,
    };
  });

  res.json({ items });
});

// PUT /api/platform/secrets/:key { value }
// Pasted with a line break, a key would end up in the text of the vendor client's
// error (CAL-115).
const putSchema = z.object({
  value: z
    .string()
    .trim()
    .min(1)
    .max(8192)
    .regex(/^\P{Cc}+$/u, "The value contains a line break or another control character."),
});

router.put("/:key", requireSuperAdmin, async (req: Request, res: Response) => {
  const key = req.params.key;
  if (!isManagedSecret(key)) {
    return res.status(400).json({ error: `Key "${key}" is not a managed secret.` });
  }
  const parsed = putSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  const meta = getSecretMeta(key)!;
  // Some mail passwords have spaces; no vendor key has.
  if (!meta.cleartext && meta.group !== "smtp" && !/^[\x21-\x7e]+$/.test(parsed.data.value)) {
    return res.status(400).json({ error: "The key contains a space or a character that no key has." });
  }
  let valueEncrypted: string;
  try {
    valueEncrypted = encryptSecret(parsed.data.value);
  } catch (err) {
    // Only our own setting can be wrong here; its message never holds the key.
    console.error("[secrets] encryption failed:", describeVendorError(err));
    return res.status(500).json({ error: "The key couldn't be encrypted. Check SECRETS_ENCRYPTION_KEY on the server." });
  }

  const actor = (req as PlatformAuthRequest).platformUser!;
  await prisma.$transaction(async (tx: Pick<typeof prisma, "platformSecret" | "auditLog">) => {
    await tx.platformSecret.upsert({
      where: { key },
      update: { valueEncrypted, updatedBy: actor.email },
      create: {
        key,
        valueEncrypted,
        updatedBy: actor.email,
        description: meta.description,
      },
    });
    await writeAuditOrThrow(tx, { actorType: "PLATFORM", actorId: actor.id, action: "secret_updated", target: key });
  });

  // Invalidate the in-memory cache so the next read picks up the new value
  // within this process. Other bundles will pick it up on TTL expiry.
  clearSecretsCache();

  res.json({ ok: true, key });
});

// DELETE /api/platform/secrets/:key — unset.
router.delete("/:key", requireSuperAdmin, async (req: Request, res: Response) => {
  const key = req.params.key;
  if (!isManagedSecret(key)) {
    return res.status(400).json({ error: `Key "${key}" is not a managed secret.` });
  }
  const actor = (req as PlatformAuthRequest).platformUser!;
  await prisma.$transaction(async (tx: Pick<typeof prisma, "platformSecret" | "auditLog">) => {
    await tx.platformSecret.deleteMany({ where: { key } });
    await writeAuditOrThrow(tx, { actorType: "PLATFORM", actorId: actor.id, action: "secret_deleted", target: key });
  });
  clearSecretsCache();
  res.json({ ok: true });
});

export default router;
