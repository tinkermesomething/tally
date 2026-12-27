import http from "node:http";
import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";

/** A stand-in for api.enablebanking.com. It is as strict as the real one about
 * the thing that is easy to get wrong: every request must carry a JWT, signed
 * RS256 with the application's key, with the application id as `kid`, the
 * right issuer and audience, and a life of at most 24 hours. The shapes it
 * returns are copied from Enable Banking's published reference. */

/** Shaped like the real AccountResource: the IBAN sits under account_id. */
export type FakeAccount = { uid: string; identification_hash: string; account_id?: { iban: string }; name?: string; details?: string };

export type FakeState = {
  aspsps: unknown[];
  /** What POST /sessions returns for the one good code. */
  session: { session_id: string; valid_until: string; accounts: FakeAccount[] };
  goodCode: string;
  /** uid -> pages of transactions. A page's continuation key is the next index. */
  pages: Record<string, unknown[][]>;
  /** When set, every page returns this key, forever (a misbehaving bank). */
  stuckKey: string | null;
  balances: Record<string, unknown[]>;
  balancesStatus: number;
  /** When set, data calls fail like a lapsed consent. */
  expired: boolean;
  requests: { method: string; path: string; query: URLSearchParams; body: unknown; headers: http.IncomingHttpHeaders }[];
};

export function newFakeState(): FakeState {
  return {
    aspsps: [],
    session: { session_id: "sess-1", valid_until: "2027-06-20T10:00:00.000000+00:00", accounts: [] },
    goodCode: "good-code",
    pages: {},
    stuckKey: null,
    balances: {},
    balancesStatus: 200,
    expired: false,
    requests: [],
  };
}

export function generateAppKey() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function checkJwt(authorization: string | undefined, applicationId: string, publicKeyPem: string): string | null {
  if (!authorization?.startsWith("Bearer ")) return "Authorization header is not provided";
  const parts = authorization.slice(7).split(".");
  if (parts.length !== 3) return "not a JWT";
  const [h, b, sig] = parts;
  const header = JSON.parse(Buffer.from(h, "base64url").toString());
  const body = JSON.parse(Buffer.from(b, "base64url").toString());
  if (header.alg !== "RS256" || header.typ !== "JWT") return "wrong header";
  if (header.kid !== applicationId) return "wrong kid";
  if (body.iss !== "enablebanking.com" || body.aud !== "api.enablebanking.com") return "wrong iss/aud";
  if (typeof body.iat !== "number" || typeof body.exp !== "number" || body.exp - body.iat > 86400 || body.exp <= Date.now() / 1000) return "bad lifetime";
  const ok = createVerify("RSA-SHA256").update(`${h}.${b}`).verify(createPublicKey(publicKeyPem), Buffer.from(sig, "base64url"));
  return ok ? null : "bad signature";
}

export async function startFakeEnableBanking(state: FakeState, applicationId: string, publicKeyPem: string) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://fake");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString();
    const body = text ? JSON.parse(text) : null;
    state.requests.push({ method: req.method ?? "GET", path: url.pathname, query: url.searchParams, body, headers: req.headers });

    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    const problem = checkJwt(req.headers.authorization, applicationId, publicKeyPem);
    if (problem) return send(401, { message: problem, code: 401, error: "UNAUTHORIZED" });

    if (req.method === "GET" && url.pathname === "/aspsps") return send(200, { aspsps: state.aspsps });
    if (req.method === "POST" && url.pathname === "/auth") {
      return send(200, { url: "https://auth.example/ais/start?sessionid=abc", authorization_id: "auth-1", psu_id_hash: "x" });
    }
    if (req.method === "POST" && url.pathname === "/sessions") {
      if (body?.code !== state.goodCode) return send(422, { message: "Invalid code", code: 422, error: "INVALID_AUTH_CODE" });
      return send(200, {
        session_id: state.session.session_id,
        accounts: state.session.accounts,
        aspsp: { name: "Bank", country: "GB" },
        psu_type: "personal",
        access: { valid_until: state.session.valid_until },
      });
    }
    const m = url.pathname.match(/^\/accounts\/([^/]+)\/(transactions|balances)$/);
    if (req.method === "GET" && m) {
      if (state.expired) return send(401, { message: "Session expired", code: 401, error: "EXPIRED_SESSION" });
      const uid = decodeURIComponent(m[1]);
      if (m[2] === "balances") {
        if (state.balancesStatus !== 200) return send(state.balancesStatus, { message: "no balances", code: state.balancesStatus, error: "ASPSP_ERROR" });
        return send(200, { balances: state.balances[uid] ?? [] });
      }
      const pages = state.pages[uid];
      if (!pages) return send(404, { message: "no such account", code: 404, error: "INVALID_ACCOUNT_ID" });
      const index = Number(url.searchParams.get("continuation_key") ?? "0");
      const next = state.stuckKey ?? (index + 1 < pages.length ? String(index + 1) : undefined);
      return send(200, { transactions: pages[state.stuckKey ? 0 : index], ...(next ? { continuation_key: next } : {}) });
    }
    return send(404, { message: "not found", code: 404, error: "NOT_FOUND" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
