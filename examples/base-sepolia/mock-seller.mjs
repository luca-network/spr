// A test seller with a mock facilitator. It speaks x402 and never touches a chain, so it runs when the Base
// Sepolia USDC faucet is behind a browser captcha. The transaction it reports is made up. A record sealed
// against it is the agent's own report. See README.md in this folder.
//
//   node examples/base-sepolia/mock-seller.mjs
//   SELLER_URL=http://127.0.0.1:4021/weather node examples/base-sepolia/pay.mjs
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";
import { recoverTypedDataAddress } from "viem";
import { encodePaymentRequiredHeader, encodePaymentResponseHeader, decodePaymentSignatureHeader } from "@x402/core/http";
import { authorizationTypes } from "@x402/evm";

const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const PRICE = process.env.PRICE ?? "10000";

export function requirements(amount, payTo) {
  return { scheme: "exact", network: "eip155:84532", asset: USDC, amount, payTo, maxTimeoutSeconds: 300, extra: { name: "USDC", version: "2" } };
}

// fetch that asks for Base Sepolia USDC, checks the EIP-3009 signature, and answers with a made-up transaction.
export function mockSellerFetch({ price = PRICE, payTo } = {}) {
  const payee = payTo ?? "0x59dd0305c70fdd714d9a022a1b0daf93e7dcec6d";
  return async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.pathname !== "/weather") return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    const sig = req.headers.get("PAYMENT-SIGNATURE") ?? req.headers.get("X-PAYMENT");
    const challenge = () => new Response(JSON.stringify({ error: "Payment required" }), { status: 402, headers: {
      "content-type": "application/json",
      "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, error: "Payment required",
        resource: { url: req.url, description: "Sample weather", mimeType: "application/json" },
        accepts: [requirements(price, payee)] }),
    } });
    if (!sig) return challenge();
    const payload = decodePaymentSignatureHeader(sig);
    const a = payload.payload?.authorization;
    if (!a) return new Response(JSON.stringify({ error: "missing authorization" }), { status: 402, headers: { "content-type": "application/json" } });
    const signer = await recoverTypedDataAddress({
      domain: { name: "USDC", version: "2", chainId: 84532, verifyingContract: USDC }, types: authorizationTypes,
      primaryType: "TransferWithAuthorization",
      message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce },
      signature: payload.payload.signature,
    });
    if (signer.toLowerCase() !== a.from.toLowerCase()) {
      return new Response(JSON.stringify({ error: "bad signature" }), { status: 402, headers: { "content-type": "application/json" } });
    }
    const tx = "0x" + a.nonce.slice(2).padEnd(64, "0").slice(0, 64);
    return new Response(JSON.stringify({ weather: "sunny", temperature: 70 }), { status: 200, headers: {
      "content-type": "application/json",
      "PAYMENT-RESPONSE": encodePaymentResponseHeader({ success: true, transaction: tx, network: "eip155:84532", payer: a.from }),
    } });
  };
}

export function startMockSeller({ port = 0, price = PRICE, payTo } = {}) {
  const fetch = mockSellerFetch({ price, payTo });
  const server = createServer(async (req, res) => {
    try {
      const host = req.headers.host ?? `127.0.0.1:${port}`;
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const init = { method: req.method, headers: req.headers };
      if (body.length) init.body = body;
      const paid = await fetch(`http://${host}${req.url}`, init);
      const headers = {};
      paid.headers.forEach((value, key) => { headers[key] = value; });
      res.writeHead(paid.status, headers);
      res.end(Buffer.from(await paid.arrayBuffer()));
    } catch (e) {
      // The detail stays in this console; the caller is told only that the seller failed.
      console.error("mock seller:", e);
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("The mock seller could not complete the request. See its console for the reason.");
    }
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}

if (invokedDirectly()) {
  const port = Number(process.env.PORT ?? 4021);
  const server = await startMockSeller({ port });
  const address = server.address();
  console.log(`Mock x402 seller at http://127.0.0.1:${address.port}/weather (price ${PRICE} USDC minor units, no chain)`);
}
