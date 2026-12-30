/**
 * PATCH /api/settings/team/:userId/role (CAL-021)
 * A role change must revoke the target user's existing JWTs (tokenVersion bump),
 * because role checks across services trust the `role` claim in the token.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { prisma } from "@callora/shared";
import settingsRouter from "../routes/settings.js";

type User = { id: string; organizationId: string; role: string; name: string; email: string; tokenVersion: number };

const store = vi.hoisted(() => ({ users: [] as any[], open: false, outside: [] as string[] }));

vi.mock("@callora/shared", async () => {
  const matches = (u: any, where: any) =>
    Object.entries(where ?? {}).every(([k, v]) => u[k] === v);
  const inside = (what: string) => void (store.open || store.outside.push(what));
  const prisma: any = {
      $transaction: vi.fn(async (work: any) => {
        store.open = true;
        try {
          return await work(prisma);
        } finally {
          store.open = false;
        }
      }),
      $queryRaw: vi.fn(async () => [{ id: "org-1" }]),
      publicApiKey: { updateMany: vi.fn(async () => (inside("keys"), { count: 2 })) },
      auditLog: { create: vi.fn(async () => (inside("audit"), {})) },
      teamInvitation: { deleteMany: vi.fn(async () => (inside("invitations"), { count: 0 })) },
      organization: { findUnique: vi.fn(async () => null), update: vi.fn(async ({ data }: any) => data), updateMany: vi.fn(async () => (inside("zapier"), { count: 1 })) },
      user: {
        findFirst: vi.fn(async ({ where }: any) => {
          const found = store.users.find((u) => matches(u, where));
          return found ? { ...found } : null;
        }),
        count: vi.fn(async ({ where }: any) => store.users.filter((u) => matches(u, where)).length),
        update: vi.fn(async ({ where, data }: any) => {
          const u = store.users.find((x) => x.id === where.id);
          if (!u) throw new Error("not found");
          for (const [k, v] of Object.entries<any>(data)) {
            u[k] = v && typeof v === "object" && "increment" in v ? u[k] + v.increment : v;
          }
          return { id: u.id, name: u.name, email: u.email, role: u.role };
        }),
      },
  };
  return { ...(await vi.importActual<object>("@callora/shared")), prisma };
});

// Auth is covered by auth-service tests; here the caller identity comes from a test header.
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: any, res: any, next: any) => {
    const raw = req.headers["x-test-user"];
    if (!raw) return res.status(401).json({ error: "Unauthorized" });
    req.user = JSON.parse(String(raw));
    next();
  },
  requireRole:
    (...roles: string[]) =>
    (req: any, res: any, next: any) =>
      roles.includes(req.user?.role) ? next() : res.status(403).json({ error: "Forbidden" }),
}));


const app = express();
app.use(express.json());
app.use("/api/settings", settingsRouter);

async function patchRole(caller: Partial<User>, userId: string, role: unknown) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const { port } = server.address() as AddressInfo;
  const payload = JSON.stringify({ role });
  try {
    return await new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method: "PATCH",
          path: `/api/settings/team/${userId}/role`,
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(payload),
            "x-test-user": JSON.stringify({ userId: caller.id, organizationId: caller.organizationId, role: caller.role }),
          },
        },
        (res) => {
          let raw = "";
          res.on("data", (c) => (raw += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : null }));
        }
      );
      req.on("error", reject);
      req.end(payload);
    });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const mk = (id: string, organizationId: string, role: string): User => ({
  id,
  organizationId,
  role,
  name: id,
  email: `${id}@test`,
  tokenVersion: 0,
});

let admin: User, admin2: User, member: User, outsider: User;

beforeEach(() => {
  vi.clearAllMocks();
  admin = mk("admin-1", "org-1", "ADMIN");
  admin2 = mk("admin-2", "org-1", "ADMIN");
  member = mk("member-1", "org-1", "MEMBER");
  outsider = mk("outsider-1", "org-2", "ADMIN");
  store.users = [admin, admin2, member, outsider];
});

describe("PATCH /api/settings/team/:userId/role", () => {
  it("revokes the target's sessions when their role changes (demotion)", async () => {
    const res = await patchRole(admin, admin2.id, "VIEWER");

    expect(res.status).toBe(200);
    expect(admin2.role).toBe("VIEWER");
    expect(admin2.tokenVersion).toBe(1);
  });

  it("revokes the target's sessions on promotion too", async () => {
    const res = await patchRole(admin, member.id, "ADMIN");

    expect(res.status).toBe(200);
    expect(member.role).toBe("ADMIN");
    expect(member.tokenVersion).toBe(1);
  });

  it("takes the API keys and the Zapier token with the admin role (CAL-077)", async () => {
    await patchRole(admin, admin2.id, "MEMBER");

    expect(prisma.publicApiKey.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { organizationId: "org-1", createdById: "admin-2", revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(prisma.organization.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "org-1", zapierTriggerToken: { not: null } },
      data: { zapierTriggerToken: null },
    });
    expect(prisma.auditLog.create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        actorId: "admin-1",
        targetOrganizationId: "org-1",
        action: "TEAM_ROLE_CHANGED",
        entityId: "admin-2",
        metadata: { from: "ADMIN", to: "MEMBER", apiKeysRevoked: 2, zapierTokenRemoved: true, invitationsWithdrawn: 0 },
      }),
    });
    expect(store.outside, "written outside the transaction").toEqual([]);
  });

  it.each(["ADMIN", "VIEWER"])("leaves the Zapier token, but no old key, when a member becomes %s", async (role) => {
    expect((await patchRole(admin, member.id, role)).status).toBe(200);

    expect(prisma.publicApiKey.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.organization.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a caller who lost the admin role while the request waited", async () => {
    admin.role = "MEMBER";
    const res = await patchRole({ ...admin, role: "ADMIN" }, admin2.id, "MEMBER");

    expect(res.status).toBe(403);
    expect(admin2.role).toBe("ADMIN");
  });

  it("does nothing (and revokes nothing) when the role is unchanged", async () => {
    const res = await patchRole(admin, member.id, "MEMBER");

    expect(res.status).toBe(200);
    expect(res.body.role).toBe("MEMBER");
    expect(member.tokenVersion).toBe(0);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it("never returns tokenVersion or other internal fields", async () => {
    const res = await patchRole(admin, member.id, "VIEWER");
    expect(Object.keys(res.body).sort()).toEqual(["email", "id", "name", "role"]);
  });

  it("cannot change the role of a user in another organization", async () => {
    const res = await patchRole(admin, outsider.id, "VIEWER");

    expect(res.status).toBe(404);
    expect(outsider.role).toBe("ADMIN");
    expect(outsider.tokenVersion).toBe(0);
  });

  it("refuses to demote the last admin", async () => {
    store.users = [admin, member];
    const res = await patchRole(admin, admin.id, "MEMBER");

    expect(res.status).toBe(400);
    expect(admin.role).toBe("ADMIN");
    expect(admin.tokenVersion).toBe(0);
  });

  it("rejects an invalid role", async () => {
    const res = await patchRole(admin, member.id, "SUPER_ADMIN");
    expect(res.status).toBe(400);
    expect(member.role).toBe("MEMBER");
  });

  it("forbids non-admins from changing roles", async () => {
    const res = await patchRole(member, admin2.id, "VIEWER");
    expect(res.status).toBe(403);
    expect(admin2.role).toBe("ADMIN");
  });
});

describe("PATCH /api/settings/ai-caller (CAL-135)", () => {
  const FINE = "We clean offices. The goal is a visit.";
  it.each([
    ["ADMIN", 200, 1, FINE], ["MEMBER", 403, 0, FINE], ["VIEWER", 403, 0, FINE],
    // Nobody can be called without a script, or with the unedited example (CAL-297).
    ["ADMIN", 400, 0, " "], ["ADMIN", 400, 0, undefined], ["ADMIN", 400, 0, "Our company offers [what you offer]."],
  ])("%s: %i", async (role, status, writes, aiSystemPrompt) => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((r) => server.once("listening", () => r()));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/settings/ai-caller`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-test-user": JSON.stringify({ organizationId: "org-1", role }) },
        body: JSON.stringify({ aiCallerName: "Sam", aiCallerCompany: "Acme", aiSystemPrompt }),
      });
      expect(res.status).toBe(status);
      expect(prisma.organization.update).toHaveBeenCalledTimes(writes);
    } finally {
      server.close();
    }
  });
});
