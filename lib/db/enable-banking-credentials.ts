import { eq } from "drizzle-orm";
import { db } from "./index";
import { enableBankingCredentials } from "./schema";
import { assertUsablePrivateKey, type EbCredentials } from "../enable-banking";

/** The signed-in user's own Enable Banking app. Per user, in their encrypted
 * file: the free personal mode only reaches accounts this app's owner linked,
 * so there is no instance-wide pair to share (compare gocardless-credentials.ts). */

export async function getEnableBankingCredentials(): Promise<EbCredentials | null> {
  const row = await db.query.enableBankingCredentials.findFirst();
  return row ? { applicationId: row.applicationId, privateKeyPem: row.privateKeyPem } : null;
}

/** Whether credentials exist, without handing the key back out - what the
 * settings UI shows once they are saved. */
export async function hasEnableBankingCredentials(): Promise<boolean> {
  return (await db.query.enableBankingCredentials.findFirst({ columns: { id: true } })) !== undefined;
}

export async function setEnableBankingCredentials(applicationId: string, privateKeyPem: string) {
  const id = applicationId.trim();
  const pem = privateKeyPem.trim();
  if (!id || !pem) throw new Error("Enter both the application id and the private key.");
  assertUsablePrivateKey(pem);
  const existing = await db.query.enableBankingCredentials.findFirst({ columns: { id: true } });
  if (existing) {
    await db
      .update(enableBankingCredentials)
      .set({ applicationId: id, privateKeyPem: pem, updatedAt: new Date().toISOString() })
      .where(eq(enableBankingCredentials.id, existing.id));
  } else {
    await db.insert(enableBankingCredentials).values({ applicationId: id, privateKeyPem: pem });
  }
}

export async function clearEnableBankingCredentials() {
  await db.delete(enableBankingCredentials);
}
