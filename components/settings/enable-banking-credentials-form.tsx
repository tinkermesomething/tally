"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { KeyRound, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { runAction } from "@/lib/action-result";
import { saveEnableBankingCredentialsAction, clearEnableBankingCredentialsAction } from "@/app/settings/bank-sync-actions";

/** The signed-in user's own Enable Banking application. Per user: the free
 * personal mode only reaches accounts its owner linked. The private key is
 * write-only here: once saved this form never shows it back. */
export function EnableBankingCredentialsForm({ configured, redirectUrl }: { configured: boolean; redirectUrl: string | null }) {
  const router = useRouter();
  const [editing, setEditing] = useState(!configured);
  const [applicationId, setApplicationId] = useState("");
  const [privateKey, setPrivateKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setBusy(true);
    setError(null);
    const err = await runAction(() => saveEnableBankingCredentialsAction(applicationId, privateKey));
    setBusy(false);
    if (err) return setError(err);
    setApplicationId("");
    setPrivateKey("");
    setEditing(false);
    router.refresh();
  }

  async function remove() {
    setBusy(true);
    setError(null);
    const err = await runAction(() => clearEnableBankingCredentialsAction());
    setBusy(false);
    if (err) return setError(err);
    setEditing(true);
    router.refresh();
  }

  if (!editing) {
    return (
      <div className="flex items-center justify-between rounded-lg border border-border p-3">
        <p className="flex items-center gap-2 text-sm">
          <KeyRound className="size-4 text-status-good" />
          Your Enable Banking application is set up.
        </p>
        <div className="flex gap-2">
          <Button type="button" size="sm" variant="outline" onClick={() => setEditing(true)}>
            Replace
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={remove}>
            <Trash2 className="size-4" />
            Remove
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <ol className="list-decimal space-y-1 pl-5 text-xs text-muted-foreground">
        <li>
          Sign in at <span className="font-medium">enablebanking.com</span> (Control Panel) and register a new <span className="font-medium">production</span> application.
        </li>
        <li>
          Make a private key and certificate, upload the certificate, and keep the private key file. The control panel shows the application id.
        </li>
        <li>
          Set the redirect URL to{" "}
          {redirectUrl ? <code className="rounded bg-muted px-1 py-0.5">{redirectUrl}</code> : "this server's address followed by /settings/enable-banking-callback"}.
        </li>
        <li>Use &quot;Activate by linking accounts&quot; to link your own bank account. It is free for personal use.</li>
        <li>Paste the application id and the private key below.</li>
      </ol>
      <div className="grid max-w-lg gap-2">
        <div className="space-y-1">
          <Label htmlFor="eb-application-id">Application id</Label>
          <Input id="eb-application-id" value={applicationId} onChange={(e) => setApplicationId(e.target.value)} autoComplete="off" />
        </div>
        <div className="space-y-1">
          <Label htmlFor="eb-private-key">Private key</Label>
          <textarea
            id="eb-private-key"
            value={privateKey}
            onChange={(e) => setPrivateKey(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            rows={5}
            placeholder={"-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY-----"}
            className="w-full rounded-md border border-input bg-transparent px-3 py-2 font-mono text-xs"
          />
        </div>
      </div>
      <div className="flex gap-2">
        <Button type="button" size="sm" disabled={!applicationId.trim() || !privateKey.trim() || busy} onClick={save}>
          {busy ? "Saving…" : "Save"}
        </Button>
        {configured && (
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setEditing(false)}>
            Cancel
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-sm text-status-critical">
          {error}
        </p>
      )}
    </div>
  );
}
