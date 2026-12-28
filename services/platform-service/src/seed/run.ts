import { prisma } from "@callora/shared";

/** For the person at the terminal. The text of any other error may hold internal details. */
export class SeedError extends Error {}

/** Runs a command and prints its answer, or why nothing was changed. */
export async function runCommand(command: (args: string[]) => Promise<string | string[]>, intro: string[] | string = []): Promise<void> {
  try {
    const answer = await command(process.argv.slice(2));
    console.log([intro, answer].flat().join("\n"));
  } catch (err) {
    const { name, code } = err as { name?: string; code?: string };
    const reason = err instanceof SeedError ? String(err).replace(/^Error: /, "") : [name, code].filter(Boolean).join(" ");
    console.error(`Nothing was changed. ${reason}`);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}
