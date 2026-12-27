"use client";

import { useState, useTransition } from "react";
import { Landmark } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { listBankInstitutions, startBankConnection } from "@/app/settings/bank-sync-actions";
import { DEFAULT_BANK_COUNTRY, bankCountriesFor, bankCountryName } from "@/lib/bank-countries";

type Institution = {
  id: string;
  name: string;
  transaction_total_days: number;
  max_access_valid_for_days: number;
};

/** The country to show first: the default when the provider covers it, else the
 * first country by name. */
function startCountry(provider: string): string {
  const list = bankCountriesFor(provider);
  return list.includes(DEFAULT_BANK_COUNTRY) ? DEFAULT_BANK_COUNTRY : (countryOptions(provider)[0]?.code ?? DEFAULT_BANK_COUNTRY);
}

function countryOptions(provider: string) {
  return bankCountriesFor(provider)
    .map((code) => ({ code, name: bankCountryName(code) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** `providers` lists only the ones that are set up, so every choice shown here
 * can actually connect. With none set up the button explains what to do. */
export function ConnectBankAccountDialog({ providers }: { providers: { id: string; label: string }[] }) {
  const [open, setOpen] = useState(false);
  const [provider, setProvider] = useState(providers[0]?.id ?? "");
  const [country, setCountry] = useState<string>(() => startCountry(providers[0]?.id ?? ""));
  const [institutions, setInstitutions] = useState<Institution[] | null>(null);
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function loadBanks(forProvider: string, forCountry: string) {
    setInstitutions(null);
    setError(null);
    startTransition(async () => {
      try {
        setInstitutions(await listBankInstitutions(forProvider, forCountry));
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load banks.");
      }
    });
  }

  function handleOpenChange(next: boolean) {
    setOpen(next);
    if (next && institutions === null) loadBanks(provider, country);
  }

  function handleProviderChange(next: string) {
    // A provider covers different countries (Enable Banking has no UK banks), so
    // keep the country only when the new provider offers it.
    const nextCountry = bankCountriesFor(next).includes(country) ? country : startCountry(next);
    setProvider(next);
    setCountry(nextCountry);
    setSearch("");
    loadBanks(next, nextCountry);
  }

  function handleCountryChange(next: string) {
    setCountry(next);
    setSearch("");
    loadBanks(provider, next);
  }

  function handleSelect(institution: Institution) {
    setError(null);
    startTransition(async () => {
      try {
        const { link } = await startBankConnection(provider, country, institution);
        window.location.href = link;
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to start connection.");
      }
    });
  }

  const filtered = institutions?.filter((i) => i.name.toLowerCase().includes(search.toLowerCase()));

  if (providers.length === 0) {
    return (
      <Button size="sm" variant="outline" disabled title="Set up a bank provider below first">
        <Landmark className="size-4" />
        Connect account
      </Button>
    );
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger
        render={
          <Button size="sm" variant="outline">
            <Landmark className="size-4" />
            Connect account
          </Button>
        }
      />
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Connect a bank account</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          {providers.length > 1 && (
            <div className="flex gap-1" role="group" aria-label="Bank provider">
              {providers.map((p) => (
                <Button
                  key={p.id}
                  type="button"
                  size="sm"
                  variant={p.id === provider ? "default" : "outline"}
                  disabled={pending}
                  onClick={() => handleProviderChange(p.id)}
                >
                  {p.label}
                </Button>
              ))}
            </div>
          )}
          <select
            aria-label="Country"
            value={country}
            disabled={pending}
            onChange={(e) => handleCountryChange(e.target.value)}
            className="h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm"
          >
            {countryOptions(provider).map(({ code, name }) => (
              <option key={code} value={code}>
                {name}
              </option>
            ))}
          </select>
          <Input
            placeholder="Search banks..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {institutions === null ? (
            <p className="text-sm text-muted-foreground">Loading banks…</p>
          ) : (
            <div className="max-h-72 space-y-1 overflow-y-auto">
              {filtered?.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  {search ? "No banks match that search." : "This provider lists no banks for that country."}
                </p>
              )}
              {filtered?.map((institution) => (
                <button
                  key={institution.id}
                  type="button"
                  disabled={pending}
                  onClick={() => handleSelect(institution)}
                  className="w-full rounded-md px-3 py-2 text-left text-sm hover:bg-muted disabled:opacity-50"
                >
                  {institution.name}
                </button>
              ))}
            </div>
          )}
          {error && <p className="text-sm text-status-critical">{error}</p>}
          <p className="text-xs text-muted-foreground">
            You&apos;ll be redirected to your bank to authorize access, then brought back here.
          </p>
        </div>
      </DialogContent>
    </Dialog>
  );
}
